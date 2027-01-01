/**
 * Reward gate — completion is a verified state, not a sentence.
 *
 * A run may only be reported as verified when a passing verification step ran
 * *after* the last mutation. A check that passed before the model edited a file
 * says nothing about the current tree, so it does not count. When the gate is
 * required and unsatisfied the issue is explicit and the runner may ask the
 * model to verify once; it never silently upgrades an unverified run.
 */

import { hasMutation, isVerificationCommand, isVerificationObservation } from './actions';
import { summarizeObservation } from './trajectory';
import type { Trajectory, VerificationPolicy, VerificationResult } from './types';

function lastMutationIndex(trajectory: Trajectory): number {
  let index = -1;
  trajectory.nodes.forEach((node, position) => {
    if (hasMutation(node.action, node.observation)) index = position;
  });
  return index;
}

export function evaluateVerification(
  trajectory: Trajectory,
  policy: VerificationPolicy,
  checkedAt: number = Date.now(),
): VerificationResult {
  if (policy === 'off') {
    return { required: false, passed: true, issues: [], evidenceNodeId: null, checkedAt };
  }

  const mutationIndex = lastMutationIndex(trajectory);
  const required = policy === 'always' || mutationIndex >= 0;
  if (!required) {
    return { required: false, passed: true, issues: [], evidenceNodeId: null, checkedAt };
  }

  const candidates = trajectory.nodes.slice(mutationIndex + 1);
  let failedCheck: string | null = null;
  for (const node of candidates) {
    if (!isVerificationObservation(node.action, node.observation)) {
      if (isVerificationCommand(node.action) && node.observation.status !== 'ok') {
        failedCheck = summarizeObservation(node.observation);
      }
      continue;
    }
    return { required, passed: true, issues: [], evidenceNodeId: node.id, checkedAt };
  }

  const issues: string[] = [];
  if (failedCheck) issues.push(`The verification step after the last change did not pass: ${failedCheck}`);
  else if (mutationIndex >= 0) {
    const changed = [...new Set(trajectory.nodes.flatMap((node) => node.observation.changedFiles))];
    issues.push(
      changed.length > 0
        ? `No passing verification ran after the last change (${changed.slice(0, 5).join(', ')}).`
        : 'No passing verification ran after the last mutation.',
    );
  } else {
    issues.push('This run requires a verification step and none ran.');
  }
  return { required, passed: false, issues, evidenceNodeId: null, checkedAt };
}
