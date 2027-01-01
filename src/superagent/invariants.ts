/**
 * System invariants. Every one is checked by a test; crash tests assert them
 * after arbitrary interleavings. A violation is a bug in the runtime, not a
 * model mistake.
 */

import { Ledger } from './ledger';
import {
  TERMINAL_STATES,
  effectClassAtMost,
  type Commitment,
  type Decision,
  type Evidence,
  type Fact,
} from './types';

export interface InvariantViolation {
  id: string;
  message: string;
  commitmentId?: string;
}

const SECRET_KEY_RE = /^(api[-_]?key|password|passwd|secret|authorization|access[-_]?token|refresh[-_]?token|private[-_]?key)$/i;
const SECRET_VALUE_RE = /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/;

function scanForSecrets(value: unknown, path: string, found: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (SECRET_VALUE_RE.test(value)) found.push(path);
    return;
  }
  if (Array.isArray(value)) {
    value.slice(0, 100).forEach((item, index) => scanForSecrets(item, `${path}[${index}]`, found, depth + 1));
    return;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key)) {
        found.push(path ? `${path}.${key}` : key);
      } else {
        scanForSecrets(child, path ? `${path}.${key}` : key, found, depth + 1);
      }
    }
  }
}

export function predicateHasEvidence(
  commitment: Commitment,
  evidence: Evidence[],
  decisions: Decision[],
): boolean {
  const humanAccepted = decisions.some(
    (decision) => decision.commitmentId === commitment.id && decision.kind === 'human' && decision.status === 'approved',
  );
  if (humanAccepted) return true;
  switch (commitment.predicate.type) {
    case 'human':
      return false;
    case 'exec':
      return evidence.some((row) => row.kind === 'test_result' || row.kind === 'tool_output');
    case 'evidence':
      return evidence.length > 0;
    case 'rubric':
      // A rubric can never close a commitment alone.
      return false;
    default:
      return false;
  }
}

export function checkInvariants(ledger: Ledger): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const commitments = ledger.listCommitments();
  const commitmentsById = new Map(commitments.map((commitment) => [commitment.id, commitment]));
  const leases = ledger.listLeases();

  const push = (id: string, message: string, commitmentId?: string) => {
    violations.push({ id, message, ...(commitmentId ? { commitmentId } : {}) });
  };

  // I1 — no orphans.
  for (const commitment of commitments) {
    if (commitment.state !== 'active' && commitment.state !== 'waiting') continue;
    const hasLease = leases.some((lease) => lease.holder === commitment.id);
    if (!commitment.wake && !hasLease) {
      push('I1', `${commitment.state} commitment has neither a wake condition nor a live lease`, commitment.id);
    }
    if (commitment.state === 'waiting' && !commitment.wake) {
      push('I1', 'waiting commitment has no wake condition', commitment.id);
    }
  }

  // I2 — single writer per resource; no lease held by a dead commitment.
  const seen = new Set<string>();
  for (const lease of leases) {
    if (seen.has(lease.resource)) {
      push('I2', `duplicate live lease for ${lease.resource}`, lease.holder);
    }
    seen.add(lease.resource);
    const holder = commitmentsById.get(lease.holder);
    if (!holder) {
      push('I2', `lease ${lease.resource} held by unknown commitment ${lease.holder}`, lease.holder);
    } else if (TERMINAL_STATES.includes(holder.state)) {
      push('I2', `lease ${lease.resource} held by terminal commitment (${holder.state})`, holder.id);
    }
  }

  // I3 — every effect is covered by a live grant, tool, class and resource.
  for (const commitment of commitments) {
    for (const effect of ledger.listEffects(commitment.id)) {
      const grant = ledger.getGrant(effect.grantId);
      if (!grant) {
        push('I3', `effect ${effect.id} has no grant`, commitment.id);
        continue;
      }
      if (grant.commitmentId !== commitment.id) {
        push('I3', `effect ${effect.id} uses a grant from another commitment`, commitment.id);
      }
      if (grant.revokedAt) {
        push('I3', `effect ${effect.id} uses a revoked grant`, commitment.id);
      }
      if (effect.createdAt > grant.expiresAt) {
        push('I3', `effect ${effect.id} was created after its grant expired`, commitment.id);
      }
      if (!grant.scope.tools.includes(effect.tool)) {
        push('I3', `effect ${effect.id} tool ${effect.tool} is outside its grant`, commitment.id);
      }
      if (!effectClassAtMost(effect.class, grant.scope.maxEffectClass)) {
        push('I3', `effect ${effect.id} class ${effect.class} exceeds its grant`, commitment.id);
      }
      if (effect.resource && !grant.scope.resources.includes(effect.resource)) {
        push('I3', `effect ${effect.id} resource ${effect.resource} is outside its grant`, commitment.id);
      }
      if (effect.class !== 'read' && !effect.resource) {
        push('I3', `effect ${effect.id} is a write without a resource`, commitment.id);
      }
    }
  }

  // I4 — delivered means evidence (or a recorded human acceptance).
  for (const commitment of commitments) {
    if (commitment.state !== 'delivered' && commitment.state !== 'closed') continue;
    const evidence = ledger.listEvidence(commitment.id);
    const decisions = ledger.listDecisions({ commitmentId: commitment.id });
    if (!predicateHasEvidence(commitment, evidence, decisions)) {
      push('I4', `${commitment.state} commitment has no satisfying evidence`, commitment.id);
    }
  }

  // I5 — irreversible effects require an approval bound to the exact payload.
  for (const commitment of commitments) {
    for (const effect of ledger.listEffects(commitment.id)) {
      if (effect.class !== 'irreversible' || effect.status !== 'committed') continue;
      const approval = ledger.findApprovedDecision(commitment.id, 'irreversible', effect.payloadHash);
      if (!approval) {
        push('I5', `irreversible effect ${effect.id} committed without a matching approval`, commitment.id);
      }
    }
  }

  // I6 — no secret material in the ledger (models see handles, not keys).
  for (const commitment of commitments) {
    for (const effect of ledger.listEffects(commitment.id)) {
      const found: string[] = [];
      scanForSecrets(effect.payload, `effect[${effect.id}]`, found);
      if (found.length > 0) {
        push('I6', `secret-like material in effect payload at ${found[0]}`, commitment.id);
      }
    }
    for (const entry of ledger.listLog(commitment.id)) {
      const found: string[] = [];
      scanForSecrets(entry.payload, `log[${entry.id}]`, found);
      if (found.length > 0) {
        push('I6', `secret-like material in commitment log at ${found[0]}`, commitment.id);
      }
    }
  }

  // I7 — no session may hold private data, untrusted content and outbound tools.
  for (const commitment of commitments) {
    for (const entry of ledger.listLog(commitment.id)) {
      if (entry.kind !== 'session') continue;
      const privateDataAccess = entry.payload.privateDataAccess === true;
      const untrustedContent = entry.payload.untrustedContent === true;
      const outbound = entry.payload.outbound === true;
      if (privateDataAccess && untrustedContent && outbound) {
        push('I7', `session ${String(entry.payload.sessionId ?? entry.id)} holds all three capabilities`, commitment.id);
      }
    }
  }

  // I8 — every outbound message is logged with a reason and policy version.
  for (const notification of ledger.listNotifications()) {
    if (!notification.reason.trim()) {
      push('I8', `notification ${notification.id} has no reason`);
    }
    if (!notification.policyVersion.trim()) {
      push('I8', `notification ${notification.id} has no policy version`);
    }
  }

  // I9 — every effect is idempotent-keyed and keys are unique.
  const effectKeys = new Set<string>();
  for (const commitment of commitments) {
    for (const effect of ledger.listEffects(commitment.id)) {
      if (!effect.idempotencyKey) {
        push('I9', `effect ${effect.id} has no idempotency key`, commitment.id);
      } else if (effectKeys.has(effect.idempotencyKey)) {
        push('I9', `duplicate idempotency key ${effect.idempotencyKey}`, commitment.id);
      } else {
        effectKeys.add(effect.idempotencyKey);
      }
    }
  }

  return violations;
}

export function assertInvariants(ledger: Ledger): void {
  const violations = checkInvariants(ledger);
  if (violations.length > 0) {
    const first = violations[0];
    throw new Error(`Invariant ${first.id} violated: ${first.message} (${violations.length} total)`);
  }
}

export function activeFactsForPrompt(facts: Fact[]): Fact[] {
  return facts.filter((fact) => fact.status === 'active' && fact.trust === 'trusted');
}
