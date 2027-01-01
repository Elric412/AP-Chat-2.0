/**
 * Authoritative execution policy.
 *
 * Every consequential action passes through `authorizeAction` immediately
 * before dispatch. The planner, the model, and child agents are inputs to this
 * function — never authorities over it. All decisions are deterministic.
 */

import type {
  ApprovalRecord,
  Budget,
  EffectKind,
  EffectSemantics,
  FailureInfo,
  PermissionEnvelope,
  RiskClass,
  ToolDescriptor,
} from './types';
import { POLICY_VERSION } from './types';

/** Ranked from least to most consequential. */
export const EFFECT_ORDER: readonly EffectKind[] = [
  'read_only',
  'idempotent_write',
  'deduplicated_write',
  'compensatable',
  'non_idempotent_write',
] as const;

export function effectRank(effect: EffectKind): number {
  return EFFECT_ORDER.indexOf(effect);
}

export function effectAtMost(effect: EffectKind, max: EffectKind): boolean {
  const a = effectRank(effect);
  const b = effectRank(max);
  return a >= 0 && b >= 0 && a <= b;
}

export function maxEffect(effects: readonly EffectKind[]): EffectKind {
  return effects.reduce<EffectKind>(
    (acc, next) => (effectRank(next) > effectRank(acc) ? next : acc),
    'read_only',
  );
}

export function riskRank(risk: RiskClass): number {
  return ['low', 'moderate', 'high', 'critical'].indexOf(risk);
}

export function riskAtLeast(risk: RiskClass, minimum: RiskClass): boolean {
  return riskRank(risk) >= riskRank(minimum);
}

export interface AuthorizationInput {
  descriptor: ToolDescriptor;
  envelope: PermissionEnvelope;
  /** Concrete target the action will touch (workspace-relative path/URL). */
  target: string | null;
  /** True when the input derives from untrusted content (web page, tool text). */
  untrusted: boolean;
  /** A model or agent asked for this; it never grants anything by itself. */
  requestedBy: 'compiler' | 'model' | 'agent' | 'recovery' | 'replay';
}

export type AuthorizationDecision = 'allow' | 'approval_required' | 'deny';

export interface AuthorizationVerdict {
  decision: AuthorizationDecision;
  reasons: string[];
  policyVersion: string;
}

/**
 * Deterministic authorization. Order matters: a denial can never be softened
 * into an approval by a later rule.
 */
export function authorizeAction(input: AuthorizationInput): AuthorizationVerdict {
  const reasons: string[] = [];
  const { descriptor, envelope } = input;

  if (!envelope.tools.includes(descriptor.id)) {
    return deny(`tool ${descriptor.id} is outside the permission envelope`);
  }
  if (!effectAtMost(descriptor.effect.kind, envelope.maxEffect)) {
    return deny(
      `effect ${descriptor.effect.kind} exceeds the envelope maximum ${envelope.maxEffect}`,
    );
  }
  if (input.untrusted && descriptor.effect.kind !== 'read_only') {
    // Prompt injection can read, but can never authorize a write.
    return deny('untrusted content cannot authorize an effectful action');
  }
  if (input.target !== null && descriptor.effect.kind !== 'read_only') {
    if (!withinResources(input.target, envelope.resources)) {
      return deny(`target ${input.target} is outside the permitted resources`);
    }
  }
  if (!Number.isFinite(descriptor.limits.timeoutMs) || descriptor.limits.timeoutMs <= 0) {
    return deny('tool has no valid timeout');
  }

  if (descriptor.effect.kind === 'non_idempotent_write' && descriptor.effect.safeToRetry === 'never') {
    reasons.push('non-idempotent action will not be retried without reconciliation');
  }

  const needsApproval =
    descriptor.alwaysRequiresApproval ||
    descriptor.risk === 'high' ||
    descriptor.risk === 'critical' ||
    descriptor.effect.kind === 'non_idempotent_write' ||
    envelope.maxEffect === 'non_idempotent_write' ||
    (descriptor.effect.kind === 'compensatable' && descriptor.risk !== 'low');

  if (needsApproval) {
    reasons.push(`exact-action approval required for ${descriptor.id}`);
    return { decision: 'approval_required', reasons, policyVersion: POLICY_VERSION };
  }
  return { decision: 'allow', reasons, policyVersion: POLICY_VERSION };
}

function deny(reason: string): AuthorizationVerdict {
  return { decision: 'deny', reasons: [reason], policyVersion: POLICY_VERSION };
}

/** A resource grant of `reports` also covers `reports/x.json`, nothing else. */
export function withinResources(target: string, resources: readonly string[]): boolean {
  if (resources.length === 0) return false;
  const normalized = target.replace(/^\.\//, '');
  if (normalized.includes('..') || normalized.startsWith('/') || /^[a-z]:\\/i.test(normalized)) {
    return false;
  }
  return resources.some((resource) => {
    const base = resource.replace(/^\.\//, '').replace(/\/+$/, '');
    if (base === '' || base === '.') return !normalized.startsWith('../');
    return normalized === base || normalized.startsWith(`${base}/`);
  });
}

/**
 * Child permissions are the intersection of the requested set and the parent
 * envelope. Delegation can only ever narrow authority.
 */
export function attenuatePermissions(
  parent: PermissionEnvelope,
  requested: Partial<PermissionEnvelope>,
): { ok: true; envelope: PermissionEnvelope } | { ok: false; reason: string } {
  if (!parent.allowDelegation) {
    return { ok: false, reason: 'parent envelope forbids delegation' };
  }
  if (parent.maxChildAgents <= 0) {
    return { ok: false, reason: 'parent envelope allows no child agents' };
  }
  const tools = (requested.tools ?? parent.tools).filter((tool) => parent.tools.includes(tool));
  if (tools.length === 0) {
    return { ok: false, reason: 'child requests no tool the parent holds' };
  }
  const resources = (requested.resources ?? parent.resources).filter((resource) =>
    parent.resources.some((parentResource) => withinResources(resource, [parentResource])),
  );
  if (resources.length === 0) {
    return { ok: false, reason: 'child requests no resource the parent holds' };
  }
  const requestedMax = requested.maxEffect ?? parent.maxEffect;
  const narrowedMax = effectAtMost(requestedMax, parent.maxEffect) ? requestedMax : parent.maxEffect;
  const childMax = Math.min(
    parent.maxChildAgents,
    Math.max(0, requested.maxChildAgents ?? 0),
  );
  return {
    ok: true,
    envelope: {
      maxEffect: narrowedMax,
      tools,
      resources,
      allowDelegation: parent.allowDelegation && (requested.allowDelegation ?? false),
      maxChildAgents: childMax,
    },
  };
}

// ─── Retry decisions ───────────────────────────────────────────────────

export type RetryDecision = 'retry_same_key' | 'reconcile_then_retry' | 'do_not_retry';

/**
 * Retry is a property of the effect contract plus the failure class, never of
 * optimism. An unknown outcome on a non-idempotent effect requires
 * reconciliation before any repeat.
 */
export function retryDecision(
  effect: EffectSemantics,
  failure: Pick<FailureInfo, 'class' | 'retryable'>,
  options: { attemptsUsed: number; maxAttempts: number },
): RetryDecision {
  if (!failure.retryable) return 'do_not_retry';
  if (options.attemptsUsed >= options.maxAttempts) return 'do_not_retry';
  if (failure.class === 'approval_denied' || failure.class === 'policy_denied' || failure.class === 'cancelled') {
    return 'do_not_retry';
  }
  if (effect.kind === 'read_only') return 'retry_same_key';
  if (effect.kind === 'idempotent_write') return 'retry_same_key';
  if (effect.kind === 'deduplicated_write' || effect.nativeIdempotencyKey) {
    return effect.safeToRetry === 'never' ? 'do_not_retry' : 'retry_same_key';
  }
  if (effect.kind === 'non_idempotent_write' || effect.safeToRetry === 'after_reconcile') {
    if (effect.canQueryStatus) return 'reconcile_then_retry';
    return 'do_not_retry';
  }
  if (effect.safeToRetry === 'always') return 'retry_same_key';
  return effect.canQueryStatus ? 'reconcile_then_retry' : 'do_not_retry';
}

// ─── Budgets ───────────────────────────────────────────────────────────

export interface BudgetUsage {
  toolCalls: number;
  retries: number;
  startedAt: number;
  artifactBytes: number;
  nodes: number;
}

export function emptyUsage(startedAt: number): BudgetUsage {
  return { toolCalls: 0, retries: 0, startedAt, artifactBytes: 0, nodes: 0 };
}

export function checkBudget(
  budget: Budget,
  usage: BudgetUsage,
  now: number,
  extra: { artifacts?: number; retry?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
  if (usage.toolCalls + 1 > budget.maxToolCalls) return { ok: false, reason: 'tool-call budget exhausted' };
  if (extra.retry && usage.retries + 1 > budget.maxRetries) return { ok: false, reason: 'retry budget exhausted' };
  if (usage.artifactBytes + (extra.artifacts ?? 0) > budget.maxArtifactBytes) {
    return { ok: false, reason: 'artifact-size budget exhausted' };
  }
  if (usage.nodes + 1 > budget.maxNodes) return { ok: false, reason: 'node budget exhausted' };
  if (now - usage.startedAt > budget.maxWallClockMs) return { ok: false, reason: 'wall-clock budget exhausted' };
  return { ok: true };
}

// ─── Exact-action approvals ────────────────────────────────────────────

export interface ApprovalBinding {
  principal: string;
  toolId: string;
  operation: string;
  target: string;
  paramsHash: string;
  scope: string;
  policyVersion: string;
}

export function approvalBindingKey(binding: ApprovalBinding): string {
  return [
    binding.principal,
    binding.toolId,
    binding.operation,
    binding.target,
    binding.paramsHash,
    binding.scope,
    binding.policyVersion,
  ].join('\u0000');
}

/**
 * An approval is valid only for the exact action it was created for, before it
 * expires and before it is consumed. Changing a parameter means a new approval.
 */
export function approvalIsUsable(
  record: ApprovalRecord,
  binding: ApprovalBinding,
  now: number,
): { ok: true } | { ok: false; reason: string } {
  if (record.consumedAt !== null) return { ok: false, reason: 'approval already consumed' };
  if (record.decision !== 'approved') return { ok: false, reason: 'approval was not granted' };
  if (record.expiresAt <= now) return { ok: false, reason: 'approval expired' };
  const expected = approvalBindingKey(binding);
  const actual = approvalBindingKey({
    principal: record.principal,
    toolId: record.toolId,
    operation: record.operation,
    target: record.target,
    paramsHash: record.paramsHash,
    scope: record.scope,
    policyVersion: record.policyVersion,
  });
  if (expected !== actual) return { ok: false, reason: 'approval is bound to a different action' };
  return { ok: true };
}
