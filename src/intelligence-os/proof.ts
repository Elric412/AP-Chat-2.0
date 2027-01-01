/**
 * Pillar 3 — Proof-Carrying Execution.
 *
 * A tool returning HTTP 200 is not proof that the work happened. Every
 * consequential action carries an explicit contract: what it intends, what must
 * already be true, what must be observably true afterwards, and how strong the
 * verification is. The engine never upgrades a model claim into a verified
 * result, and an unverifiable write reports `unknown_outcome` rather than
 * success.
 *
 * Authorization is an injected port. This module does not replace the
 * kernel's permission system; it records and enforces the verdict that system
 * produced, and fails closed when no verdict is available.
 */

import type {
  ActionContract,
  ActionOutcome,
  ActionOutcomeStatus,
  BudgetDimension,
  EvidenceRecord,
  EvidenceStrength,
  ObservationSet,
  PostconditionCheck,
  PreconditionCheck,
  PreconditionResult,
  RiskClass,
  VerificationMethod,
} from './types';
import { evidenceMeets } from './types';
import type { IntelligenceStore } from './store';
import { journalEvent } from './store';
import type { Ports } from './util';
import { hashJson, refusal, unique } from './util';

export interface AuthorizationContext {
  readonly allowedScopes: readonly string[];
  readonly approvals: readonly { readonly id: string; readonly paramsHash: string }[];
  /** Params hash of the exact action being attempted. */
  readonly paramsHash: string;
  readonly budget: Readonly<Record<BudgetDimension, number>>;
  readonly revisions: Readonly<Record<string, string>>;
  readonly now: number;
}

export interface ActionReadiness {
  readonly ok: boolean;
  readonly results: readonly PreconditionResult[];
  readonly requiredStrength: EvidenceStrength;
  readonly blockedReason: string | null;
}

export interface ActionExecutionInput {
  readonly run: () => Promise<{ readonly ok: boolean; readonly detail: string; readonly externalRef?: string | null }>;
  readonly observe: () => Promise<ObservationSet>;
  readonly authorization: AuthorizationContext;
}

export interface ActionExecutionResult {
  readonly outcome: ActionOutcome;
  readonly evidence: readonly EvidenceRecord[];
}

export interface Authorizer {
  /** Verdict from the existing permission system, not a new one. */
  authorize(contract: ActionContract): { readonly allowed: boolean; readonly reason: string };
}

function checkPrecondition(check: PreconditionCheck, ctx: AuthorizationContext, observation: ObservationSet): PreconditionResult {
  switch (check.kind) {
    case 'resource_exists':
      return { id: check.kind, passed: check.ref in observation.resources, detail: check.ref };
    case 'hash_matches': {
      const actual = observation.resources[check.ref];
      return { id: check.kind, passed: actual !== undefined && hashJson({ content: actual }) === check.sha256, detail: check.ref };
    }
    case 'authorized':
      return { id: check.kind, passed: ctx.allowedScopes.includes(check.scope), detail: check.scope };
    case 'approval_bound':
      return {
        id: check.kind,
        passed: ctx.approvals.some((approval) => approval.id === check.approvalId && approval.paramsHash === ctx.paramsHash),
        detail: check.approvalId,
      };
    case 'budget_at_least':
      return { id: check.kind, passed: (ctx.budget[check.dimension] ?? 0) >= check.amount, detail: `${check.dimension}>=${check.amount}` };
    case 'revision_matches':
      return { id: check.kind, passed: ctx.revisions[check.ref] === check.revision, detail: check.ref };
    default:
      return { id: 'unknown_check', passed: false, detail: 'unrecognized precondition; treated as failed' };
  }
}

/** Risk-adaptive verification: higher impact demands stronger evidence. */
export function requiredEvidenceStrength(risk: RiskClass, verification: VerificationMethod): EvidenceStrength {
  if (verification === 'human') return 'human';
  if (verification === 'independent') return 'independent';
  if (verification === 'deterministic') {
    if (risk === 'critical') return 'independent';
    return 'deterministic';
  }
  if (verification === 'observed') return 'observed';
  return 'observed';
}

export function preflight(contract: ActionContract, ctx: AuthorizationContext, observation: ObservationSet): ActionReadiness {
  const results = contract.preconditions.map((precondition) => {
    const result = checkPrecondition(precondition.check, ctx, observation);
    return { ...result, id: precondition.id };
  });
  const required = requiredEvidenceStrength(contract.risk, contract.verification);
  const failed = results.filter((result) => !result.passed);
  let blockedReason: string | null = null;
  if (failed.length > 0) blockedReason = `preconditions failed: ${failed.map((item) => item.id).join(', ')}`;
  else if (contract.verification === 'unverifiable' && contract.effect !== 'read_only') {
    blockedReason = 'a consequential action cannot run without a verification method';
  }
  return { ok: blockedReason === null, results, requiredStrength: required, blockedReason };
}

function checkPostcondition(check: PostconditionCheck, observation: ObservationSet): { readonly passed: boolean; readonly observed: string } {
  switch (check.kind) {
    case 'resource_exists':
      return { passed: check.ref in observation.resources, observed: check.ref in observation.resources ? 'present' : 'missing' };
    case 'hash_equals': {
      const content = observation.resources[check.ref];
      const actual = content === undefined ? 'missing' : hashJson({ content });
      return { passed: actual === check.sha256, observed: actual };
    }
    case 'contains': {
      const content = observation.resources[check.ref];
      return { passed: content !== undefined && content.includes(check.text), observed: content === undefined ? 'missing' : 'content read' };
    }
    case 'json_has_keys': {
      const content = observation.resources[check.ref];
      if (content === undefined) return { passed: false, observed: 'missing' };
      try {
        // Safety: a parsed JSON value is only inspected structurally here, and
        // every key read is checked with `in` before use.
        const parsed = JSON.parse(content) as Record<string, unknown> | null;
        if (!parsed || typeof parsed !== 'object') return { passed: false, observed: 'not an object' };
        const record = parsed;
        const missing = check.keys.filter((key) => !(key in record));
        return { passed: missing.length === 0, observed: missing.length === 0 ? 'all keys present' : `missing ${missing.join(', ')}` };
      } catch {
        return { passed: false, observed: 'invalid json' };
      }
    }
    case 'test_passed':
      return { passed: observation.passedTests.includes(check.ref), observed: check.ref };
    case 'external_ref_recorded':
      return { passed: observation.externalRefs.includes(check.ref), observed: check.ref };
    case 'observation_matches':
      return { passed: observation.observations[check.key] === check.expected, observed: observation.observations[check.key] ?? 'absent' };
    default:
      return { passed: false, observed: 'unrecognized postcondition' };
  }
}

function outcomeStatus(
  contract: ActionContract,
  runOk: boolean,
  requiredPassed: boolean,
  relevantPassed: boolean,
  verificationPossible: boolean,
): ActionOutcomeStatus {
  if (!runOk) {
    return contract.effect === 'non_idempotent_write' ? 'reconciliation_required' : 'failed';
  }
  if (!verificationPossible) return 'unknown_outcome';
  if (requiredPassed) return 'verified_success';
  if (relevantPassed) return 'partial_success';
  return 'verification_failed';
}

export class EvidenceGraph {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly ports: Ports,
  ) {}

  record(input: Omit<EvidenceRecord, 'id' | 'at'>): EvidenceRecord {
    const record: EvidenceRecord = { ...input, id: this.ports.nextId('ev'), at: this.ports.clock.now() };
    this.store.put('evidence', record.id, record);
    return record;
  }

  get(id: string): EvidenceRecord | null {
    return this.store.get('evidence', id);
  }

  forMission(missionId: string): EvidenceRecord[] {
    return this.store.list('evidence').filter((record) => record.missionId === missionId);
  }

  forCondition(conditionId: string): EvidenceRecord[] {
    return this.store.list('evidence').filter((record) => record.conditionIds.includes(conditionId));
  }

  /** Transitively collect the records a claim rests on. */
  lineage(id: string): EvidenceRecord[] {
    const seen = new Set<string>();
    const out: EvidenceRecord[] = [];
    const stack = [id];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || seen.has(current)) continue;
      seen.add(current);
      const record = this.get(current);
      if (!record) continue;
      out.push(record);
      stack.push(...record.derivedFrom);
    }
    return out;
  }

  /** A claim is supported only when trusted evidence of the needed strength exists. */
  supports(conditionId: string, required: EvidenceStrength): { readonly supported: boolean; readonly evidenceIds: readonly string[] } {
    const records = this.forCondition(conditionId).filter(
      (record) => record.result === 'pass' && record.trust === 'trusted' && evidenceMeets(record.strength, required),
    );
    return { supported: records.length > 0, evidenceIds: records.map((record) => record.id) };
  }
}

export class ActionEngine {
  readonly evidence: EvidenceGraph;

  constructor(
    private readonly store: IntelligenceStore,
    private readonly ports: Ports,
    private readonly authorizer: Authorizer,
  ) {
    this.evidence = new EvidenceGraph(store, ports);
  }

  /** What the runtime knows before dispatch. Used by the UI to show blockers. */
  async preview(contract: ActionContract, input: { readonly observe: () => Promise<ObservationSet>; readonly authorization: AuthorizationContext }): Promise<ActionReadiness> {
    const observation = await input.observe();
    return preflight(contract, input.authorization, observation);
  }

  async execute(contract: ActionContract, input: ActionExecutionInput): Promise<ActionExecutionResult> {
    // Persist before dispatch: a crash leaves a contract to reconcile against.
    this.store.put('actions', contract.id, contract);
    const before = await input.observe();
    const readiness = preflight(contract, input.authorization, before);
    const decision = this.authorizer.authorize(contract);
    const evidence: EvidenceRecord[] = [];
    const reasons: string[] = [];

    if (!decision.allowed) {
      const record = this.evidence.record({
        missionId: contract.missionId,
        objectiveId: contract.objectiveId,
        actionId: contract.id,
        kind: 'verification',
        trust: 'trusted',
        method: 'authorization_denied',
        expected: contract.authorization.scope,
        observed: decision.reason,
        result: 'fail',
        strength: 'observed',
        conditionIds: [],
        derivedFrom: [],
      });
      evidence.push(record);
      return this.finish(contract, 'failed', readiness.results, evidence, [`authorization refused: ${decision.reason}`]);
    }
    if (!readiness.ok) {
      const record = this.evidence.record({
        missionId: contract.missionId,
        objectiveId: contract.objectiveId,
        actionId: contract.id,
        kind: 'verification',
        trust: 'trusted',
        method: 'precondition_check',
        expected: 'all preconditions',
        observed: readiness.blockedReason ?? 'blocked',
        result: 'fail',
        strength: 'deterministic',
        conditionIds: [],
        derivedFrom: [],
      });
      evidence.push(record);
      return this.finish(contract, 'failed', readiness.results, evidence, [readiness.blockedReason ?? 'precondition failure']);
    }

    let runOk = false;
    let runDetail = '';
    try {
      const result = await input.run();
      runOk = result.ok;
      runDetail = result.detail;
    } catch (error) {
      runDetail = error instanceof Error ? error.message : 'action threw';
      runOk = false;
    }

    const after = await input.observe();
    // A write with no postcondition has no way to prove its effect. It runs,
    // but the outcome is `unknown`, never `verified_success`.
    const verificationPossible = contract.verification !== 'unverifiable' && (contract.postconditions.length > 0 || contract.effect === 'read_only');
    let requiredFailed = false;
    let requiredPassed = false;
    let anyPassed = false;

    for (const postcondition of contract.postconditions) {
      const checked = checkPostcondition(postcondition.check, after);
      const strength: EvidenceStrength = contract.verification === 'human'
        ? 'human'
        : contract.verification === 'independent'
          ? 'independent'
          : contract.verification === 'deterministic'
            ? 'deterministic'
            : 'observed';
      const result = !verificationPossible ? 'unknown' : checked.passed ? 'pass' : 'fail';
      const record = this.evidence.record({
        missionId: contract.missionId,
        objectiveId: contract.objectiveId,
        actionId: contract.id,
        kind: 'verification',
        trust: 'trusted',
        method: `postcondition:${postcondition.check.kind}`,
        expected: postcondition.description,
        observed: checked.observed,
        result,
        strength: verifiedStrength(contract.verification, strength),
        conditionIds: [],
        derivedFrom: [],
      });
      evidence.push(record);
      if (checked.passed) anyPassed = true;
      if (postcondition.required) {
        if (!checked.passed) requiredFailed = true;
        if (checked.passed) requiredPassed = true;
      }
    }

    const hasRequired = contract.postconditions.some((postcondition) => postcondition.required);
    requiredPassed = hasRequired ? !requiredFailed : anyPassed;

    const status = outcomeStatus(contract, runOk, requiredPassed, anyPassed, verificationPossible);
    reasons.push(runDetail || (runOk ? 'action completed' : 'action failed'));
    if (!verificationPossible) reasons.push('verification method cannot prove the effect');
    if (requiredFailed) reasons.push('a required postcondition did not hold');

    const evidenceStrength = requiredEvidenceStrength(contract.risk, contract.verification);
    const strongest = evidence.reduce<EvidenceStrength>((current, record) => {
      if (record.result !== 'pass') return current;
      return evidenceMeets(record.strength, current) ? record.strength : current;
    }, 'observed');
    if (status === 'verified_success' && !evidenceMeets(strongest, evidenceStrength)) {
      reasons.push(`verified evidence ${strongest} is weaker than required ${evidenceStrength}`);
      return this.finish(contract, 'unknown_outcome', readiness.results, evidence, reasons);
    }

    return this.finish(contract, status, readiness.results, evidence, reasons);
  }

  private finish(
    contract: ActionContract,
    status: ActionOutcomeStatus,
    preconditions: readonly PreconditionResult[],
    evidence: readonly EvidenceRecord[],
    reasons: readonly string[],
  ): ActionExecutionResult {
    const outcome: ActionOutcome = {
      actionId: contract.id,
      status,
      preconditions,
      evidenceIds: evidence.map((record) => record.id),
      reasons: unique(reasons),
      at: this.ports.clock.now(),
    };
    this.store.put('outcomes', `${contract.id}:${outcome.at}`, outcome);
    journalEvent(this.store, outcome.at, 'action_verified', `Action ${contract.intent} -> ${status}`, {
      missionId: contract.missionId,
      correlationId: contract.id,
      payload: { status, evidence: evidence.length, risk: contract.risk },
    });
    return { outcome, evidence };
  }
}

function verifiedStrength(method: VerificationMethod, declared: EvidenceStrength): EvidenceStrength {
  if (method === 'unverifiable') return 'observed';
  return declared;
}

export function ensureContract(contract: ActionContract): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly detail: string } {
  if (!contract.intent.trim()) return refusal('invalid_contract', 'intent is required');
  if (!contract.target.trim()) return refusal('invalid_contract', 'target is required');
  if (contract.effect !== 'read_only' && !contract.authorization.approved && contract.risk !== 'low') {
    return refusal('authorization_missing', `${contract.risk} write requires an approval`);
  }
  if (contract.effect === 'non_idempotent_write' && !contract.idempotencyKey) {
    return refusal('idempotency_missing', 'a non-idempotent write needs an idempotency key');
  }
  if (contract.timeoutMs <= 0) return refusal('invalid_contract', 'timeout must be positive');
  return { ok: true };
}
