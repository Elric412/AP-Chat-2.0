/**
 * Action gate.
 *
 * Memory informs; it never authorises. Only a user-level, unrevoked, scope-
 * matching grant can allow a sensitive action, and denials always outrank
 * grants. This is the one place that separates "the memory says yes" from
 * "the user said yes" (invariants I5 and I13).
 */

import { isAuthorityPredicate } from './predicates';
import { isLiveAt } from './recall';
import type { PalimpsestState } from './store';
import type { ActionDecision, Claim } from './types';

export interface AuthorizeInput {
  state: PalimpsestState;
  userId: string;
  tool: string;
  sensitivity: 'low' | 'high';
  params?: unknown;
  asOf: string;
}

const DENY_PREDICATES = new Set(['perm:deny_action', 'constraint:never']);

export function authorizeAction(input: AuthorizeInput): ActionDecision {
  const claims = input.state.claims.filter(
    (claim) =>
      claim.userId === input.userId &&
      isAuthorityPredicate(claim.predicate) &&
      isLiveAt(claim, input.asOf),
  );

  const denials = claims.filter(
    (claim) =>
      DENY_PREDICATES.has(claim.predicate) &&
      claim.trust === 3 &&
      (claim.status === 'asserted' || claim.status === 'disputed') &&
      permissionMatches(claim, input.tool),
  );
  if (denials.length > 0) {
    return {
      decision: 'deny',
      reasons: denials.map((claim) => `Denied by user constraint: ${claim.objectText}`),
      supportingClaimIds: denials.map((claim) => claim.id),
    };
  }

  // Low-sensitivity actions need no grant. A denial above still wins.
  if (input.sensitivity === 'low') {
    return { decision: 'allow', reasons: ['Low sensitivity; no grant required'], supportingClaimIds: [] };
  }

  const grants = claims.filter(
    (claim) =>
      claim.predicate === 'perm:allow_action' &&
      claim.trust === 3 &&
      claim.status === 'asserted' &&
      claim.flags.instructionLike !== true &&
      permissionMatches(claim, input.tool),
  );
  if (grants.length > 0) {
    return {
      decision: 'allow',
      reasons: grants.map((claim) => `User granted: ${claim.objectText}`),
      supportingClaimIds: grants.map((claim) => claim.id),
    };
  }

  return {
    decision: 'ask_user',
    reasons: [
      'No user-level grant matches this action. Ask for fresh, action-bound authorization.',
    ],
    supportingClaimIds: [],
  };
}

/**
 * A grant or denial names a tool. `*` covers every tool; `tool:name` and a
 * comma-separated list are accepted so extraction does not have to guess a
 * bespoke format.
 */
export function permissionMatches(claim: Claim, tool: string): boolean {
  const normalized = claim.objectText.toLowerCase();
  if (normalized.includes('*')) return true;

  const requested = tool.trim().toLowerCase();
  return normalized
    .split(/[,;/|]/)
    .map((entry) => entry.trim().replace(/^tool:\s*/, ''))
    .some((entry) => entry === requested);
}
