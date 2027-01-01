/**
 * In-process ledger for the super-agent.
 *
 * Every mutation is an explicit method so the same seam can be reimplemented
 * on Postgres (with the same append-only log semantics) without changing the
 * scheduler, effects proxy, or verifier. Reads return clones: callers cannot
 * mutate durable state by accident.
 */

import { uuidv7 } from '../lib/uuid';
import {
  ACTIVE_STATES,
  TERMINAL_STATES,
  effectClassAtMost,
  effectClassRank,
  type Commitment,
  type CommitmentLogEntry,
  type CommitmentLogKind,
  type CommitmentState,
  type Decision,
  type DecisionCard,
  type DecisionKind,
  type Effect,
  type EffectClass,
  type EffectStatus,
  type Envelope,
  type EventRecord,
  type Evidence,
  type Fact,
  type Grant,
  type GrantBudget,
  type GrantScope,
  type GrantUsage,
  type ModelUsage,
  type Notification,
  type NotificationReaction,
  type NotificationTier,
  type Predicate,
  type TriageOutput,
  type TriageRecord,
  type Trust,
  type TrustLedgerRow,
  type TrustMode,
  type WakeCondition,
  type WriteLease,
  type PlanStep,
} from './types';

export class SuperAgentError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SuperAgentError';
  }
}

export interface LedgerOptions {
  now?: () => number;
  idFactory?: (prefix: string) => string;
  onChange?: () => void;
}

export interface CreateCommitmentInput {
  ownerUser: string;
  title: string;
  intent: string;
  predicate: Predicate;
  envelope: Envelope;
  state?: 'proposed' | 'active';
  wake?: WakeCondition | null;
  priority?: number;
  dueAt?: number | null;
  parentId?: string | null;
  originEvent?: number | null;
  plan?: PlanStep[];
}

export interface CreateGrantInput {
  commitmentId: string;
  parent?: string | null;
  scope: GrantScope;
  budget: GrantBudget;
  expiresAt: number;
}

export interface CreateEffectInput {
  commitmentId: string;
  grantId: string;
  tool: string;
  class: EffectClass;
  resource: string | null;
  payload: Record<string, unknown>;
  payloadHash: string;
  idempotencyKey: string;
  status?: EffectStatus;
  decisionId?: string | null;
  stagedDiff?: unknown;
  output?: string | null;
}

export interface CreateDecisionInput {
  commitmentId: string | null;
  kind: DecisionKind;
  card: DecisionCard;
  payloadHash?: string | null;
}

export interface RecordNotificationInput {
  userId: string;
  channel: string;
  tier: NotificationTier;
  reason: string;
  commitmentId?: string | null;
  propensity: number;
  policyVersion: string;
}

export interface LedgerSnapshot {
  version: 1;
  counters: Record<string, number>;
  events: EventRecord[];
  commitments: Commitment[];
  logs: CommitmentLogEntry[];
  leases: WriteLease[];
  facts: Fact[];
  evidence: Evidence[];
  effects: Effect[];
  grants: Grant[];
  decisions: Decision[];
  notifications: Notification[];
  trust: TrustLedgerRow[];
  triage: TriageRecord[];
}

const ALLOWED_TRANSITIONS: Record<CommitmentState, CommitmentState[]> = {
  proposed: ['active', 'cancelled'],
  active: ['waiting', 'verifying', 'awaiting_human', 'cancelled', 'failed'],
  waiting: ['active', 'cancelled', 'failed'],
  verifying: ['delivered', 'active', 'awaiting_human', 'failed', 'cancelled'],
  awaiting_human: ['active', 'verifying', 'delivered', 'cancelled', 'failed'],
  delivered: ['closed', 'cancelled'],
  closed: ['active'],
  cancelled: [],
  failed: ['active'],
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function clone<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(isNonEmptyString).map((v) => v.trim()))];
}

export class Ledger {
  private readonly nowFn: () => number;
  private readonly idFactory: (prefix: string) => string;
  private readonly onChange?: () => void;

  private counters: Record<string, number> = {};
  private eventRows: EventRecord[] = [];
  private commitments = new Map<string, Commitment>();
  private logs: CommitmentLogEntry[] = [];
  private leaseRows = new Map<string, WriteLease>();
  private factRows: Fact[] = [];
  private evidenceRows: Evidence[] = [];
  private effectRows: Effect[] = [];
  private grants = new Map<string, Grant>();
  private decisionRows: Decision[] = [];
  private notificationRows: Notification[] = [];
  private trustRows = new Map<string, TrustLedgerRow>();
  private triageRows: TriageRecord[] = [];
  private eventDedupe = new Map<string, number>();
  private effectIdempotency = new Map<string, number>();

  constructor(options: LedgerOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? ((prefix) => `${prefix}_${uuidv7()}`);
    this.onChange = options.onChange;
  }

  public now(): number {
    return this.nowFn();
  }

  private next(prefix: string): number {
    this.counters[prefix] = (this.counters[prefix] ?? 0) + 1;
    return this.counters[prefix];
  }

  private changed(): void {
    this.onChange?.();
  }

  private id(prefix: string): string {
    return this.idFactory(prefix);
  }

  // ── Events ──────────────────────────────────────────────────────────

  public appendEvent(input: {
    source: string;
    actor?: string | null;
    trust: Trust;
    kind: string;
    payload: Record<string, unknown>;
    dedupeKey?: string | null;
    ts?: number;
  }): { event: EventRecord; duplicate: boolean } {
    if (!isNonEmptyString(input.source)) {
      throw new SuperAgentError('INVALID_EVENT', 'Event source is required.');
    }
    if (!isNonEmptyString(input.kind)) {
      throw new SuperAgentError('INVALID_EVENT', 'Event kind is required.');
    }
    const dedupeKey = input.dedupeKey?.trim() || null;
    if (dedupeKey) {
      const existing = this.eventDedupe.get(dedupeKey);
      if (existing !== undefined) {
        const event = this.eventRows.find((row) => row.id === existing);
        if (event) return { event: clone(event), duplicate: true };
      }
    }

    const event: EventRecord = {
      id: this.next('event'),
      ts: input.ts ?? this.now(),
      source: input.source.trim(),
      actor: input.actor?.trim() || null,
      trust: input.trust,
      kind: input.kind.trim(),
      payload: clone(input.payload),
      dedupeKey,
    };
    this.eventRows.push(event);
    if (dedupeKey) this.eventDedupe.set(dedupeKey, event.id);
    this.changed();
    return { event: clone(event), duplicate: false };
  }

  public getEvent(id: number): EventRecord | null {
    const row = this.eventRows.find((event) => event.id === id);
    return row ? clone(row) : null;
  }

  public listEvents(filter: { since?: number; source?: string; kind?: string; limit?: number } = {}): EventRecord[] {
    let rows = this.eventRows.filter((event) => (filter.since ? event.id > filter.since : true));
    if (filter.source) rows = rows.filter((event) => event.source === filter.source);
    if (filter.kind) rows = rows.filter((event) => event.kind === filter.kind);
    rows = rows.slice().sort((a, b) => a.id - b.id);
    if (filter.limit && filter.limit > 0) rows = rows.slice(-filter.limit);
    return clone(rows);
  }

  // ── Commitments ─────────────────────────────────────────────────────

  public createCommitment(input: CreateCommitmentInput): Commitment {
    if (!isNonEmptyString(input.ownerUser)) {
      throw new SuperAgentError('INVALID_COMMITMENT', 'Commitment owner is required.');
    }
    if (!isNonEmptyString(input.title) || input.title.length > 200) {
      throw new SuperAgentError('INVALID_COMMITMENT', 'Commitment title must be 1-200 characters.');
    }
    if (!isNonEmptyString(input.intent)) {
      throw new SuperAgentError('INVALID_COMMITMENT', 'Commitment intent is required.');
    }
    this.assertPredicate(input.predicate);
    this.assertEnvelope(input.envelope);

    const state = input.state ?? 'proposed';
    if (state !== 'proposed' && state !== 'active') {
      throw new SuperAgentError('INVALID_COMMITMENT', 'A new commitment starts proposed or active.');
    }
    const now = this.now();
    const wake = state === 'active'
      ? (input.wake ?? { type: 'time', spec: { at: now } })
      : (input.wake ?? null);

    const commitment: Commitment = {
      id: this.id('cmt'),
      createdAt: now,
      ownerUser: input.ownerUser.trim(),
      title: input.title.trim(),
      intent: input.intent.trim(),
      state,
      predicate: clone(input.predicate),
      envelope: {
        ...clone(input.envelope),
        resources: uniqueStrings(input.envelope.resources),
        tools: uniqueStrings(input.envelope.tools),
      },
      wake: wake ? clone(wake) : null,
      priority: Number.isFinite(input.priority) ? Number(input.priority) : 50,
      dueAt: input.dueAt ?? null,
      parentId: input.parentId ?? null,
      originEvent: input.originEvent ?? null,
      closedAt: null,
      version: 1,
      ...(input.plan && input.plan.length > 0 ? { plan: clone(input.plan) } : {}),
    };
    this.commitments.set(commitment.id, commitment);
    this.appendLog(commitment.id, 'summary', {
      event: 'created',
      state,
      title: commitment.title,
    });
    this.changed();
    return clone(commitment);
  }

  private assertPredicate(predicate: Predicate): void {
    if (!predicate || !predicate.type) {
      throw new SuperAgentError('INVALID_PREDICATE', 'A predicate is required.');
    }
    if (!['exec', 'evidence', 'rubric', 'human'].includes(predicate.type)) {
      throw new SuperAgentError('INVALID_PREDICATE', `Unknown predicate type: ${String(predicate.type)}`);
    }
    if (predicate.type === 'exec' && !isNonEmptyString(predicate.spec.command)) {
      throw new SuperAgentError('INVALID_PREDICATE', 'An exec predicate needs spec.command.');
    }
    if (predicate.type === 'evidence' && !isNonEmptyString(predicate.spec.check)) {
      throw new SuperAgentError('INVALID_PREDICATE', 'An evidence predicate needs spec.check.');
    }
    if (predicate.type === 'rubric' && !isNonEmptyString(predicate.spec.rubric)) {
      throw new SuperAgentError('INVALID_PREDICATE', 'A rubric predicate needs spec.rubric.');
    }
  }

  private assertEnvelope(envelope: Envelope): void {
    if (!envelope || effectClassRank(envelope.maxEffectClass) < 0) {
      throw new SuperAgentError('INVALID_ENVELOPE', 'An envelope with a valid maxEffectClass is required.');
    }
    if (!Number.isFinite(envelope.budgetUsd) || envelope.budgetUsd < 0) {
      throw new SuperAgentError('INVALID_ENVELOPE', 'budgetUsd must be a non-negative number.');
    }
    if (!Number.isFinite(envelope.budgetTokens) || envelope.budgetTokens < 0) {
      throw new SuperAgentError('INVALID_ENVELOPE', 'budgetTokens must be a non-negative number.');
    }
    if (!Array.isArray(envelope.resources) || !Array.isArray(envelope.tools)) {
      throw new SuperAgentError('INVALID_ENVELOPE', 'envelope resources and tools must be arrays.');
    }
  }

  public getCommitment(id: string): Commitment | null {
    const row = this.commitments.get(id);
    return row ? clone(row) : null;
  }

  public listCommitments(
    filter: { state?: CommitmentState | CommitmentState[]; ownerUser?: string; limit?: number } = {},
  ): Commitment[] {
    let rows = [...this.commitments.values()];
    if (filter.ownerUser) rows = rows.filter((row) => row.ownerUser === filter.ownerUser);
    if (filter.state) {
      const states = Array.isArray(filter.state) ? filter.state : [filter.state];
      rows = rows.filter((row) => states.includes(row.state));
    }
    rows.sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      const aDue = a.dueAt ?? Number.MAX_SAFE_INTEGER;
      const bDue = b.dueAt ?? Number.MAX_SAFE_INTEGER;
      if (aDue !== bDue) return aDue - bDue;
      return a.createdAt - b.createdAt;
    });
    if (filter.limit && filter.limit > 0) rows = rows.slice(0, filter.limit);
    return clone(rows);
  }

  public updateCommitment(
    id: string,
    patch: Partial<Pick<Commitment, 'title' | 'intent' | 'priority' | 'dueAt' | 'wake' | 'plan' | 'predicate' | 'envelope'>>,
    expectedVersion?: number,
  ): Commitment {
    const row = this.requireCommitment(id);
    if (expectedVersion !== undefined && row.version !== expectedVersion) {
      throw new SuperAgentError('VERSION_CONFLICT', `Commitment ${id} changed (expected v${expectedVersion}, found v${row.version}).`);
    }
    if (patch.predicate) this.assertPredicate(patch.predicate);
    if (patch.envelope) this.assertEnvelope(patch.envelope);
    if (patch.title !== undefined && (!isNonEmptyString(patch.title) || patch.title.length > 200)) {
      throw new SuperAgentError('INVALID_COMMITMENT', 'Commitment title must be 1-200 characters.');
    }
    const next: Commitment = {
      ...row,
      ...clone(patch),
      version: row.version + 1,
    };
    this.commitments.set(id, next);
    this.changed();
    return clone(next);
  }

  public transition(id: string, to: CommitmentState): Commitment {
    const row = this.requireCommitment(id);
    if (row.state === to) return clone(row);
    const allowed = ALLOWED_TRANSITIONS[row.state] ?? [];
    if (!allowed.includes(to)) {
      throw new SuperAgentError('INVALID_TRANSITION', `Cannot move ${row.state} -> ${to}.`);
    }
    if (to === 'waiting' && !row.wake) {
      throw new SuperAgentError('INVALID_WAKE', 'A waiting commitment needs a wake condition.');
    }
    const now = this.now();
    const next: Commitment = {
      ...row,
      state: to,
      version: row.version + 1,
      closedAt: TERMINAL_STATES.includes(to)
        ? now
        : to === 'delivered'
          ? now
          : null,
      wake:
        to === 'active'
          ? (row.wake ?? { type: 'time', spec: { at: now } })
          : TERMINAL_STATES.includes(to)
            ? null
            : row.wake,
    };
    this.commitments.set(id, next);
    this.appendLog(id, 'summary', { event: 'state', from: row.state, to });
    this.changed();
    return clone(next);
  }

  public setWake(id: string, wake: WakeCondition | null): Commitment {
    const row = this.requireCommitment(id);
    const next: Commitment = { ...row, wake: wake ? clone(wake) : null, version: row.version + 1 };
    this.commitments.set(id, next);
    this.changed();
    return clone(next);
  }

  public requireCommitment(id: string): Commitment {
    const row = this.commitments.get(id);
    if (!row) throw new SuperAgentError('COMMITMENT_NOT_FOUND', `Commitment ${id} does not exist.`);
    return row;
  }

  // ── Commit log ──────────────────────────────────────────────────────

  public appendLog(commitmentId: string, kind: CommitmentLogKind, payload: Record<string, unknown>): CommitmentLogEntry {
    this.requireCommitment(commitmentId);
    const entry: CommitmentLogEntry = {
      id: this.next('log'),
      commitmentId,
      ts: this.now(),
      kind,
      payload: clone(payload),
    };
    this.logs.push(entry);
    this.changed();
    return clone(entry);
  }

  public listLog(
    commitmentId: string,
    options: { sinceId?: number; limit?: number } = {},
  ): CommitmentLogEntry[] {
    let rows = this.logs.filter(
      (entry) => entry.commitmentId === commitmentId && (options.sinceId ? entry.id > options.sinceId : true),
    );
    if (options.limit && options.limit > 0) rows = rows.slice(-options.limit);
    return clone(rows);
  }

  // ── Write leases ────────────────────────────────────────────────────

  public acquireLeases(
    resources: string[],
    holder: string,
    ttlMs: number,
  ): { ok: boolean; conflicts: string[]; leases: WriteLease[] } {
    const distinct = uniqueStrings(resources);
    if (distinct.length === 0) return { ok: true, conflicts: [], leases: [] };
    this.sweepExpiredLeases();
    const conflicts = distinct.filter((resource) => {
      const lease = this.leaseRows.get(resource);
      return Boolean(lease && lease.holder !== holder);
    });
    if (conflicts.length > 0) return { ok: false, conflicts, leases: [] };

    const expiresAt = this.now() + Math.max(1_000, ttlMs);
    const leases = distinct.map((resource) => {
      const existing = this.leaseRows.get(resource);
      return {
        resource,
        holder,
        expiresAt: Math.max(existing?.expiresAt ?? 0, expiresAt),
      } satisfies WriteLease;
    });
    for (const lease of leases) this.leaseRows.set(lease.resource, lease);
    this.changed();
    return { ok: true, conflicts: [], leases: clone(leases) };
  }

  public releaseLeases(holder: string): void {
    let removed = false;
    for (const [resource, lease] of this.leaseRows) {
      if (lease.holder === holder) {
        this.leaseRows.delete(resource);
        removed = true;
      }
    }
    if (removed) this.changed();
  }

  public getLease(resource: string): WriteLease | null {
    this.sweepExpiredLeases();
    const lease = this.leaseRows.get(resource);
    return lease ? clone(lease) : null;
  }

  public listLeases(): WriteLease[] {
    this.sweepExpiredLeases();
    return clone([...this.leaseRows.values()]);
  }

  public sweepExpiredLeases(): void {
    const now = this.now();
    let removed = false;
    for (const [resource, lease] of this.leaseRows) {
      if (lease.expiresAt <= now) {
        this.leaseRows.delete(resource);
        removed = true;
      }
    }
    if (removed) this.changed();
  }

  // ── Grants ──────────────────────────────────────────────────────────

  public createGrant(input: CreateGrantInput): Grant {
    const commitment = this.requireCommitment(input.commitmentId);
    if (!Array.isArray(input.scope.tools) || !Array.isArray(input.scope.resources)) {
      throw new SuperAgentError('INVALID_GRANT', 'Grant scope needs tools and resources arrays.');
    }
    if (!Number.isFinite(input.expiresAt) || input.expiresAt <= this.now()) {
      throw new SuperAgentError('INVALID_GRANT', 'Grant expiry must be in the future.');
    }
    if (
      input.budget.usd < 0 ||
      input.budget.tokens < 0 ||
      input.budget.calls < 0 ||
      !Number.isFinite(input.budget.usd) ||
      !Number.isFinite(input.budget.tokens) ||
      !Number.isFinite(input.budget.calls)
    ) {
      throw new SuperAgentError('INVALID_GRANT', 'Grant budgets must be non-negative numbers.');
    }
    const grant: Grant = {
      id: this.id('grant'),
      commitmentId: commitment.id,
      parent: input.parent ?? null,
      scope: {
        tools: uniqueStrings(input.scope.tools),
        resources: uniqueStrings(input.scope.resources),
        maxEffectClass: input.scope.maxEffectClass,
      },
      budget: clone(input.budget),
      used: { usd: 0, tokens: 0, calls: 0 },
      expiresAt: input.expiresAt,
      revokedAt: null,
    };
    this.grants.set(grant.id, grant);
    this.changed();
    return clone(grant);
  }

  public attenuateGrant(
    parentId: string,
    requested: {
      scope: GrantScope;
      budget: GrantBudget;
      expiresAt: number;
    },
  ): Grant {
    const parent = this.requireGrant(parentId);
    if (parent.revokedAt) throw new SuperAgentError('GRANT_REVOKED', 'The parent grant was revoked.');
    if (requested.expiresAt > parent.expiresAt) {
      throw new SuperAgentError('GRANT_ATTENUATION', 'Child grant expiry exceeds its parent.');
    }
    if (!isScopeSubset(requested.scope, parent.scope)) {
      throw new SuperAgentError('GRANT_ATTENUATION', 'Child scope is not a subset of the parent scope.');
    }
    const remaining = remainingBudget(parent);
    if (
      requested.budget.usd > remaining.usd ||
      requested.budget.tokens > remaining.tokens ||
      requested.budget.calls > remaining.calls
    ) {
      throw new SuperAgentError('GRANT_ATTENUATION', 'Child budget exceeds the parent remaining budget.');
    }
    return this.createGrant({
      commitmentId: parent.commitmentId,
      parent: parent.id,
      scope: requested.scope,
      budget: requested.budget,
      expiresAt: requested.expiresAt,
    });
  }

  public getGrant(id: string): Grant | null {
    const grant = this.grants.get(id);
    return grant ? clone(grant) : null;
  }

  public requireGrant(id: string): Grant {
    const grant = this.grants.get(id);
    if (!grant) throw new SuperAgentError('GRANT_NOT_FOUND', `Grant ${id} does not exist.`);
    return grant;
  }

  public listGrants(commitmentId?: string): Grant[] {
    let rows = [...this.grants.values()];
    if (commitmentId) rows = rows.filter((grant) => grant.commitmentId === commitmentId);
    return clone(rows);
  }

  public revokeGrant(id: string): void {
    const grant = this.requireGrant(id);
    grant.revokedAt = this.now();
    this.changed();
  }

  public chargeGrant(id: string, usage: Partial<GrantUsage>): void {
    const grant = this.requireGrant(id);
    grant.used = {
      usd: grant.used.usd + (usage.usd ?? 0),
      tokens: grant.used.tokens + (usage.tokens ?? 0),
      calls: grant.used.calls + (usage.calls ?? 0),
    };
    this.changed();
  }

  // ── Evidence ────────────────────────────────────────────────────────

  public addEvidence(input: {
    commitmentId: string;
    kind: Evidence['kind'];
    uri: string;
    sha256?: string | null;
    summary?: string | null;
  }): Evidence {
    this.requireCommitment(input.commitmentId);
    if (!isNonEmptyString(input.uri)) {
      throw new SuperAgentError('INVALID_EVIDENCE', 'Evidence needs a URI.');
    }
    const evidence: Evidence = {
      id: this.next('evidence'),
      commitmentId: input.commitmentId,
      kind: input.kind,
      uri: input.uri,
      sha256: input.sha256 ?? null,
      summary: input.summary ?? null,
      createdAt: this.now(),
    };
    this.evidenceRows.push(evidence);
    this.changed();
    return clone(evidence);
  }

  public listEvidence(commitmentId: string): Evidence[] {
    return clone(this.evidenceRows.filter((row) => row.commitmentId === commitmentId));
  }

  // ── Facts ───────────────────────────────────────────────────────────

  public addFact(input: {
    subject: string;
    predicate: string;
    object: unknown;
    validFrom?: number;
    validTo?: number | null;
    trust: Trust;
    status?: Fact['status'];
    sourceEvent?: number | null;
    evidenceId?: number | null;
  }): Fact {
    if (!isNonEmptyString(input.subject) || !isNonEmptyString(input.predicate)) {
      throw new SuperAgentError('INVALID_FACT', 'A fact needs a subject and a predicate.');
    }
    const now = this.now();
    const validFrom = input.validFrom ?? now;
    // Facts from untrusted events can never enter an active prompt prefix.
    const status = input.trust === 'untrusted' ? 'proposed' : (input.status ?? 'active');
    if (status === 'active') {
      for (const row of this.factRows) {
        if (row.subject === input.subject && row.predicate === input.predicate && row.status === 'active' && row.validTo === null) {
          row.status = 'superseded';
          row.validTo = validFrom;
        }
      }
    }
    const fact: Fact = {
      id: this.next('fact'),
      subject: input.subject,
      predicate: input.predicate,
      object: clone(input.object),
      validFrom,
      validTo: input.validTo ?? null,
      recordedAt: now,
      sourceEvent: input.sourceEvent ?? null,
      evidenceId: input.evidenceId ?? null,
      trust: input.trust,
      status,
    };
    this.factRows.push(fact);
    this.changed();
    return clone(fact);
  }

  /** Promote an untrusted proposal only after trusted evidence confirms it. */
  public confirmFact(id: number, evidenceId: number | null): Fact {
    const fact = this.factRows.find((row) => row.id === id);
    if (!fact) throw new SuperAgentError('FACT_NOT_FOUND', `Fact ${id} does not exist.`);
    if (fact.status !== 'proposed') {
      throw new SuperAgentError('INVALID_FACT', 'Only proposed facts can be confirmed.');
    }
    for (const row of this.factRows) {
      if (row.id !== fact.id && row.subject === fact.subject && row.predicate === fact.predicate && row.status === 'active' && row.validTo === null) {
        row.status = 'superseded';
        row.validTo = this.now();
      }
    }
    fact.status = 'active';
    fact.evidenceId = evidenceId;
    this.changed();
    return clone(fact);
  }

  public listFacts(
    filter: { subject?: string; predicate?: string; asOf?: number; includeProposed?: boolean } = {},
  ): Fact[] {
    const asOf = filter.asOf ?? this.now();
    let rows = this.factRows.filter((row) => {
      if (!filter.includeProposed && row.status !== 'active') return false;
      if (filter.subject && row.subject !== filter.subject) return false;
      if (filter.predicate && row.predicate !== filter.predicate) return false;
      return row.validFrom <= asOf && (row.validTo === null || row.validTo > asOf);
    });
    rows = rows.slice().sort((a, b) => b.recordedAt - a.recordedAt);
    return clone(rows);
  }

  // ── Effects ─────────────────────────────────────────────────────────

  public createEffect(input: CreateEffectInput): Effect {
    const commitment = this.requireCommitment(input.commitmentId);
    const grant = this.requireGrant(input.grantId);
    if (grant.commitmentId !== commitment.id) {
      throw new SuperAgentError('INVALID_EFFECT', 'The grant belongs to a different commitment.');
    }
    if (this.effectIdempotency.has(input.idempotencyKey)) {
      throw new SuperAgentError('DUPLICATE_EFFECT', `Effect idempotency key already used: ${input.idempotencyKey}`);
    }
    if (!isNonEmptyString(input.payloadHash) || !isNonEmptyString(input.idempotencyKey)) {
      throw new SuperAgentError('INVALID_EFFECT', 'Effects need a payload hash and idempotency key.');
    }
    const effect: Effect = {
      id: this.next('effect'),
      commitmentId: input.commitmentId,
      grantId: input.grantId,
      tool: input.tool,
      class: input.class,
      resource: input.resource,
      payload: clone(input.payload),
      payloadHash: input.payloadHash,
      idempotencyKey: input.idempotencyKey,
      status: input.status ?? 'staged',
      stagedDiff: clone(input.stagedDiff ?? null),
      output: input.output ?? null,
      decisionId: input.decisionId ?? null,
      createdAt: this.now(),
      committedAt: null,
    };
    this.effectRows.push(effect);
    this.effectIdempotency.set(effect.idempotencyKey, effect.id);
    this.changed();
    return clone(effect);
  }

  public getEffect(id: number): Effect | null {
    const row = this.effectRows.find((effect) => effect.id === id);
    return row ? clone(row) : null;
  }

  public getEffectByIdempotencyKey(key: string): Effect | null {
    const id = this.effectIdempotency.get(key);
    if (id === undefined) return null;
    return this.getEffect(id);
  }

  public listEffects(commitmentId: string): Effect[] {
    return clone(this.effectRows.filter((row) => row.commitmentId === commitmentId));
  }

  public updateEffect(
    id: number,
    patch: Partial<Pick<Effect, 'status' | 'output' | 'stagedDiff' | 'decisionId' | 'committedAt'>>,
  ): Effect {
    const row = this.effectRows.find((effect) => effect.id === id);
    if (!row) throw new SuperAgentError('EFFECT_NOT_FOUND', `Effect ${id} does not exist.`);
    Object.assign(row, clone(patch));
    this.changed();
    return clone(row);
  }

  // ── Decisions ───────────────────────────────────────────────────────

  public createDecision(input: CreateDecisionInput): Decision {
    if (input.commitmentId) this.requireCommitment(input.commitmentId);
    const card = input.card;
    if (!isNonEmptyString(card.title)) {
      throw new SuperAgentError('INVALID_CARD', 'A decision card needs a title.');
    }
    if (!Array.isArray(card.options) || card.options.length === 0) {
      throw new SuperAgentError('INVALID_CARD', 'A decision card needs at least one option.');
    }
    const optionIds = new Set(card.options.map((option) => option.id));
    if (optionIds.size !== card.options.length) {
      throw new SuperAgentError('INVALID_CARD', 'Decision option ids must be unique.');
    }
    if (!optionIds.has(card.recommended)) {
      throw new SuperAgentError('INVALID_CARD', 'The recommended option must exist on the card.');
    }
    if (!isNonEmptyString(card.undo)) {
      throw new SuperAgentError('INVALID_CARD', 'A decision card must state how to undo the action.');
    }
    if (!card.defaultIfNoReply && input.kind !== 'irreversible') {
      throw new SuperAgentError('INVALID_CARD', 'Only irreversible cards may omit a default action.');
    }
    if (input.kind === 'irreversible' && !isNonEmptyString(input.payloadHash)) {
      throw new SuperAgentError('INVALID_CARD', 'Irreversible decisions must bind to a payload hash.');
    }
    const decision: Decision = {
      id: this.id('decision'),
      commitmentId: input.commitmentId,
      kind: input.kind,
      card: clone(card),
      payloadHash: input.payloadHash ?? null,
      status: 'open',
      optionId: null,
      decidedBy: null,
      decidedAt: null,
      outcomeAfter: null,
      createdAt: this.now(),
    };
    this.decisionRows.push(decision);
    if (input.commitmentId) {
      this.appendLog(input.commitmentId, 'decision', {
        event: 'opened',
        decisionId: decision.id,
        kind: input.kind,
        title: card.title,
      });
    }
    this.changed();
    return clone(decision);
  }

  public getDecision(id: string): Decision | null {
    const row = this.decisionRows.find((decision) => decision.id === id);
    return row ? clone(row) : null;
  }

  public listDecisions(
    filter: { commitmentId?: string; status?: Decision['status']; limit?: number } = {},
  ): Decision[] {
    let rows = this.decisionRows.filter((decision) => {
      if (filter.commitmentId && decision.commitmentId !== filter.commitmentId) return false;
      if (filter.status && decision.status !== filter.status) return false;
      return true;
    });
    rows = rows.slice().sort((a, b) => b.createdAt - a.createdAt);
    if (filter.limit && filter.limit > 0) rows = rows.slice(0, filter.limit);
    return clone(rows);
  }

  public decideDecision(
    id: string,
    optionId: string,
    decidedBy: string,
    outcome?: unknown,
  ): Decision {
    const row = this.decisionRows.find((decision) => decision.id === id);
    if (!row) throw new SuperAgentError('DECISION_NOT_FOUND', `Decision ${id} does not exist.`);
    if (row.status !== 'open') {
      throw new SuperAgentError('DECISION_CLOSED', `Decision ${id} is already ${row.status}.`);
    }
    const option = row.card.options.find((candidate) => candidate.id === optionId);
    if (!option) throw new SuperAgentError('INVALID_OPTION', `Option ${optionId} is not on the card.`);
    row.status = optionId === 'reject' || optionId === 'cancel' ? 'rejected' : 'approved';
    row.optionId = optionId;
    row.decidedBy = decidedBy;
    row.decidedAt = this.now();
    row.outcomeAfter = outcome ?? null;
    if (row.commitmentId) {
      this.appendLog(row.commitmentId, 'decision', {
        event: 'resolved',
        decisionId: row.id,
        optionId,
        status: row.status,
      });
    }
    this.changed();
    return clone(row);
  }

  public findApprovedDecision(commitmentId: string, kind: DecisionKind, payloadHash?: string): Decision | null {
    const match = this.decisionRows.find((decision) => {
      if (decision.commitmentId !== commitmentId) return false;
      if (decision.kind !== kind) return false;
      if (decision.status !== 'approved') return false;
      if (payloadHash !== undefined && decision.payloadHash !== payloadHash) return false;
      return true;
    });
    return match ? clone(match) : null;
  }

  // ── Attention & trust ───────────────────────────────────────────────

  public recordNotification(input: RecordNotificationInput): Notification {
    if (!isNonEmptyString(input.reason)) {
      throw new SuperAgentError('INVALID_NOTIFICATION', 'Every notification needs a reason.');
    }
    if (!Number.isInteger(input.tier) || input.tier < 0 || input.tier > 4) {
      throw new SuperAgentError('INVALID_NOTIFICATION', 'Notification tier must be 0-4.');
    }
    const notification: Notification = {
      id: this.next('notification'),
      userId: input.userId,
      channel: input.channel,
      tier: input.tier as NotificationTier,
      reason: input.reason,
      commitmentId: input.commitmentId ?? null,
      sentAt: this.now(),
      reaction: null,
      reactionTs: null,
      propensity: Math.min(1, Math.max(0, input.propensity)),
      policyVersion: input.policyVersion,
    };
    this.notificationRows.push(notification);
    this.changed();
    return clone(notification);
  }

  public listNotifications(
    filter: { userId?: string; since?: number; limit?: number } = {},
  ): Notification[] {
    let rows = this.notificationRows.filter((notification) => {
      if (filter.userId && notification.userId !== filter.userId) return false;
      if (filter.since && notification.sentAt < filter.since) return false;
      return true;
    });
    rows = rows.slice().sort((a, b) => b.sentAt - a.sentAt);
    if (filter.limit && filter.limit > 0) rows = rows.slice(0, filter.limit);
    return clone(rows);
  }

  public recordReaction(id: number, reaction: NotificationReaction): Notification {
    const row = this.notificationRows.find((notification) => notification.id === id);
    if (!row) throw new SuperAgentError('NOTIFICATION_NOT_FOUND', `Notification ${id} does not exist.`);
    row.reaction = reaction;
    row.reactionTs = this.now();
    this.changed();
    return clone(row);
  }

  public getTrust(userId: string, actionClass: string, modelVersion = 'unset'): TrustLedgerRow {
    const key = `${userId}:${actionClass}`;
    const row = this.trustRows.get(key);
    if (row) return clone(row);
    const created: TrustLedgerRow = {
      userId,
      actionClass,
      mode: 'ask',
      verifiedOk: 0,
      incidents: 0,
      lastIncident: null,
      modelVersion,
      updatedAt: this.now(),
    };
    this.trustRows.set(key, created);
    return clone(created);
  }

  public setTrustMode(userId: string, actionClass: string, mode: TrustMode, modelVersion: string): TrustLedgerRow {
    const current = this.getTrust(userId, actionClass, modelVersion);
    const key = `${userId}:${actionClass}`;
    const next: TrustLedgerRow = {
      ...current,
      mode,
      modelVersion,
      updatedAt: this.now(),
    };
    this.trustRows.set(key, next);
    this.changed();
    return clone(next);
  }

  public recordVerifiedSuccess(
    userId: string,
    actionClass: string,
    options: { modelVersion: string; lowRisk: boolean },
  ): TrustLedgerRow {
    const current = this.getTrust(userId, actionClass, options.modelVersion);
    const now = this.now();
    const modelChanged = current.modelVersion !== options.modelVersion;
    const base: TrustLedgerRow = modelChanged
      ? { ...current, mode: 'guard', verifiedOk: 0, modelVersion: options.modelVersion }
      : current;
    const verifiedOk = base.verifiedOk + 1;
    let mode: TrustMode = base.mode;
    if (mode === 'ask' && verifiedOk >= 10) mode = 'guard';
    if (
      mode === 'guard' &&
      verifiedOk >= 20 &&
      options.lowRisk &&
      (base.lastIncident === null || now - base.lastIncident > 30 * 24 * 60 * 60 * 1000)
    ) {
      mode = 'auto';
    }
    const next: TrustLedgerRow = {
      ...base,
      mode,
      verifiedOk,
      updatedAt: now,
    };
    this.trustRows.set(`${userId}:${actionClass}`, next);
    this.changed();
    return clone(next);
  }

  public recordIncident(userId: string, actionClass: string, modelVersion: string): TrustLedgerRow {
    const current = this.getTrust(userId, actionClass, modelVersion);
    const next: TrustLedgerRow = {
      ...current,
      mode: 'ask',
      incidents: current.incidents + 1,
      lastIncident: this.now(),
      modelVersion,
      updatedAt: this.now(),
    };
    this.trustRows.set(`${userId}:${actionClass}`, next);
    this.changed();
    return clone(next);
  }

  // ── Triage & usage ──────────────────────────────────────────────────

  public recordTriage(input: {
    eventId: number | null;
    model: string;
    input: Record<string, unknown>;
    output: TriageOutput;
    alternatives: Array<{ action: TriageOutput['action']; confidence: number }>;
  }): TriageRecord {
    const record: TriageRecord = {
      id: this.next('triage'),
      ts: this.now(),
      eventId: input.eventId,
      model: input.model,
      input: clone(input.input),
      output: clone(input.output),
      alternatives: clone(input.alternatives),
    };
    this.triageRows.push(record);
    this.changed();
    return clone(record);
  }

  public listTriage(limit = 50): TriageRecord[] {
    return clone(this.triageRows.slice(-Math.max(1, limit)));
  }

  public recordUsage(commitmentId: string, usage: ModelUsage): void {
    if (usage.inputTokens < 0 || usage.outputTokens < 0 || usage.costUsd < 0) {
      throw new SuperAgentError('INVALID_USAGE', 'Usage counters cannot be negative.');
    }
    this.appendLog(commitmentId, 'usage', { ...usage });
  }

  public usageFor(commitmentId: string): {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    calls: number;
    costUsd: number;
  } {
    const totals = {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      calls: 0,
      costUsd: 0,
    };
    for (const entry of this.logs) {
      if (entry.commitmentId !== commitmentId || entry.kind !== 'usage') continue;
      const payload = entry.payload as unknown as Partial<ModelUsage>;
      totals.inputTokens += Number(payload.inputTokens ?? 0);
      totals.outputTokens += Number(payload.outputTokens ?? 0);
      totals.cachedInputTokens += Number(payload.cachedInputTokens ?? 0);
      totals.cacheWriteTokens += Number(payload.cacheWriteTokens ?? 0);
      totals.costUsd += Number(payload.costUsd ?? 0);
      totals.calls += 1;
    }
    return totals;
  }

  public totalUsage(): {
    inputTokens: number;
    cachedInputTokens: number;
    costUsd: number;
    calls: number;
  } {
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let costUsd = 0;
    let calls = 0;
    for (const entry of this.logs) {
      if (entry.kind !== 'usage') continue;
      const payload = entry.payload as unknown as Partial<ModelUsage>;
      inputTokens += Number(payload.inputTokens ?? 0);
      cachedInputTokens += Number(payload.cachedInputTokens ?? 0);
      costUsd += Number(payload.costUsd ?? 0);
      calls += 1;
    }
    return { inputTokens, cachedInputTokens, costUsd, calls };
  }

  // ── Serialization ───────────────────────────────────────────────────

  public toJSON(): LedgerSnapshot {
    return clone({
      version: 1 as const,
      counters: this.counters,
      events: this.eventRows,
      commitments: [...this.commitments.values()],
      logs: this.logs,
      leases: [...this.leaseRows.values()],
      facts: this.factRows,
      evidence: this.evidenceRows,
      effects: this.effectRows,
      grants: [...this.grants.values()],
      decisions: this.decisionRows,
      notifications: this.notificationRows,
      trust: [...this.trustRows.values()],
      triage: this.triageRows,
    });
  }

  public loadSnapshot(snapshot: LedgerSnapshot): void {
    if (!snapshot || snapshot.version !== 1) {
      throw new SuperAgentError('INVALID_SNAPSHOT', 'Unsupported ledger snapshot version.');
    }
    this.counters = { ...snapshot.counters };
    this.eventRows = clone(snapshot.events ?? []);
    this.commitments = new Map((snapshot.commitments ?? []).map((row) => [row.id, clone(row)]));
    this.logs = clone(snapshot.logs ?? []);
    this.leaseRows = new Map((snapshot.leases ?? []).map((row) => [row.resource, clone(row)]));
    this.factRows = clone(snapshot.facts ?? []);
    this.evidenceRows = clone(snapshot.evidence ?? []);
    this.effectRows = clone(snapshot.effects ?? []);
    this.grants = new Map((snapshot.grants ?? []).map((row) => [row.id, clone(row)]));
    this.decisionRows = clone(snapshot.decisions ?? []);
    this.notificationRows = clone(snapshot.notifications ?? []);
    this.trustRows = new Map(
      (snapshot.trust ?? []).map((row) => [`${row.userId}:${row.actionClass}`, clone(row)]),
    );
    this.triageRows = clone(snapshot.triage ?? []);
    this.eventDedupe = new Map();
    for (const event of this.eventRows) {
      if (event.dedupeKey) this.eventDedupe.set(event.dedupeKey, event.id);
    }
    this.effectIdempotency = new Map();
    for (const effect of this.effectRows) {
      this.effectIdempotency.set(effect.idempotencyKey, effect.id);
    }
    this.changed();
  }

  // ── Helpers exposed for invariants and tests ────────────────────────

  public isActive(state: CommitmentState): boolean {
    return ACTIVE_STATES.includes(state);
  }

  public commitmentByOriginEvent(eventId: number): Commitment | null {
    const row = [...this.commitments.values()].find((commitment) => commitment.originEvent === eventId);
    return row ? clone(row) : null;
  }

  public validateId(id: string): boolean {
    return UUID_RE.test(id) || id.startsWith('cmt_') || id.startsWith('grant_') || id.startsWith('decision_');
  }
}

export function remainingBudget(grant: Grant): GrantBudget {
  return {
    usd: Math.max(0, grant.budget.usd - grant.used.usd),
    tokens: Math.max(0, grant.budget.tokens - grant.used.tokens),
    calls: Math.max(0, grant.budget.calls - grant.used.calls),
  };
}

export function isScopeSubset(child: GrantScope, parent: GrantScope): boolean {
  if (!effectClassAtMost(child.maxEffectClass, parent.maxEffectClass)) return false;
  if (child.tools.some((tool) => !parent.tools.includes(tool))) return false;
  if (child.resources.some((resource) => !parent.resources.includes(resource))) return false;
  return true;
}
