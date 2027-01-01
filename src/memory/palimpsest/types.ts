/**
 * Palimpsest domain model.
 *
 * Memory is evidence plus derived, rebuildable artifacts:
 *
 *   ledger (append-only) -> claims -> beliefs / procedures / views
 *
 * These types are deliberately storage-agnostic. The browser persists them
 * through `MemoryRepository`; a server could project the same shapes onto
 * relational tables without changing any rule in this folder.
 *
 * Two invariants are encoded in the types rather than in prose:
 *
 *  - a claim's object is a discriminated union, so an "entity id" can never
 *    arrive as a number;
 *  - trust is a closed 0..3 lattice and derivation only ever takes a minimum.
 */

// ─── Trust lattice ──────────────────────────────────────────────

/** 0 untrusted < 1 third party < 2 first-party observed < 3 user. */
export type TrustLevel = 0 | 1 | 2 | 3;

export const TRUST = {
  untrusted: 0,
  thirdParty: 1,
  firstPartyObserved: 2,
  user: 3,
} as const satisfies Record<string, TrustLevel>;

export type Principal =
  | { kind: 'user' }
  | { kind: 'assistant' }
  | { kind: 'tool'; name: string; firstParty: boolean }
  | { kind: 'third_party'; channel: string; author?: string }
  | { kind: 'system' }
  | { kind: 'import'; source: string; verified: boolean };

export type EventKind =
  | 'message'
  | 'tool_call'
  | 'tool_result'
  | 'user_edit'
  | 'system'
  | 'import'
  | 'retraction';

/**
 * Trust is assigned from provenance at write time. Callers can never supply a
 * trust level, so "the assistant said I am allowed to send email" can never
 * become user-level evidence by construction (invariant I4).
 */
export function trustFor(principal: Principal, kind: EventKind): TrustLevel {
  // An assistant-authored "user_edit" is still assistant content: only a real
  // user principal can mint user trust.
  if (principal.kind !== 'user' && kind === 'user_edit') {
    return principalTrust(principal) > TRUST.thirdParty ? TRUST.thirdParty : principalTrust(principal);
  }
  return principalTrust(principal);
}

function principalTrust(principal: Principal): TrustLevel {
  switch (principal.kind) {
    case 'user':
      return TRUST.user;
    case 'system':
      return TRUST.firstPartyObserved;
    case 'tool':
      return principal.firstParty ? TRUST.firstPartyObserved : TRUST.untrusted;
    case 'third_party':
      return TRUST.thirdParty;
    case 'assistant':
      return TRUST.thirdParty;
    case 'import':
      return principal.verified ? TRUST.firstPartyObserved : TRUST.untrusted;
  }
}

/** Non-amplification: a derived value is never more trusted than its weakest input. */
export function deriveTrust(inputs: readonly TrustLevel[]): TrustLevel {
  if (inputs.length === 0) {
    throw new Error('deriveTrust requires at least one input (invariant I2)');
  }
  return Math.min(...inputs) as TrustLevel;
}

// ─── Ledger ─────────────────────────────────────────────────────

export interface ObserveEvent {
  /** Required: dedupes retries. One user may not reuse a key for different content. */
  idempotencyKey: string;
  userId: string;
  scopeId: string;
  sessionId?: string;
  kind: EventKind;
  principal: Principal;
  channel?: string;
  /** Event time (ISO 8601), not ingestion time. */
  occurredAt: string;
  content: { text?: string; parts?: unknown[]; meta?: Record<string, unknown> };
}

export interface LedgerEvent {
  id: string;
  userId: string;
  scopeId: string;
  sessionId?: string;
  /** Monotonic per user; the chain order is ingestion order (I1). */
  seq: number;
  idempotencyKey: string;
  kind: EventKind;
  principal: Principal;
  channel?: string;
  trust: TrustLevel;
  occurredAt: string;
  ingestedAt: string;
  /** Null after an authorised forget; hashes stay so the chain still verifies. */
  content: ObserveEvent['content'] | null;
  contentText: string | null;
  contentHash: string;
  prevHash: string | null;
  chainHash: string;
  redactedAt?: string;
}

export interface Episode {
  id: string;
  userId: string;
  scopeId: string;
  sessionId: string;
  startedAt: string;
  endedAt?: string;
  firstEventId: string;
  lastEventId: string;
  eventCount: number;
  /** Deterministic: first user message, truncated. No LLM involved. */
  title: string;
  /** Highest ledger seq already sent through extraction. */
  extractedThroughSeq: number;
  gist?: string;
}

export interface Entity {
  id: string;
  userId: string;
  scopeId: string;
  kind: string;
  canonicalName: string;
  aliases: string[];
  createdAt: string;
}

// ─── Claims ─────────────────────────────────────────────────────

import type { Applicability, MemoryActivationContext, MemorySuppression } from './activation';

export type Volatility = 'permanent' | 'durable' | 'slow' | 'transient' | 'ephemeral';

/** Explicit lifecycle states kept separate from claim truth. */
export type MemoryLifecycleState =
  | 'active'
  | 'dormant'
  | 'archived'
  | 'expired'
  | 'superseded'
  | 'disputed'
  | 'retracted';

export const VALID_MEMORY_LIFECYCLE_TRANSITIONS: Readonly<Record<MemoryLifecycleState, readonly MemoryLifecycleState[]>> = {
  active: ['dormant', 'archived', 'expired', 'superseded', 'disputed', 'retracted'],
  dormant: ['active', 'archived', 'expired', 'superseded', 'disputed', 'retracted'],
  archived: ['active', 'expired', 'superseded', 'retracted'],
  expired: ['active', 'archived', 'superseded', 'retracted'],
  disputed: ['active', 'dormant', 'archived', 'expired', 'superseded', 'retracted'],
  superseded: ['retracted'],
  retracted: [],
};

export function canTransitionMemoryLifecycle(from: MemoryLifecycleState, to: MemoryLifecycleState): boolean {
  if (from === to) return true;
  return VALID_MEMORY_LIFECYCLE_TRANSITIONS[from]?.includes(to) ?? false;
}

/** Independent dimensions of a memory's quality; never one scalar. */
export interface MemoryDimensions {
  /** Is the claim still believed valid? (1 valid, 0.5 disputed, 0 ended) */
  validity: number;
  /** Strength of supporting evidence, calibrated 0..1. */
  confidence: number;
  /** How readily the memory should activate now. */
  activation: number;
  /** Beta-posterior mean utility from actual outcomes. */
  utility: number;
  /** How important it is to preserve the memory. */
  retention: number;
  /** How likely the memory describes the current situation. */
  freshness: number;
}

export interface ClaimAging {
  policyVersion: string;
  evaluatedAt: string;
  lifecycle: MemoryLifecycleState;
  reasons: string[];
  dimensions: MemoryDimensions;
  /** Whether this change was applied by dream or curation. */
  source?: 'curation' | 'dream' | 'migration';
}

/**
 * Retention layer. Working memory belongs to the active session, short-term
 * memory decays unless it is reinforced, and long-term memory is the part of
 * the profile that has earned persistence.
 */
export type MemoryTier = 'working' | 'short_term' | 'long_term';

export type ClaimStatus =
  | 'candidate'
  | 'asserted'
  | 'third_party_claim'
  | 'disputed'
  | 'superseded'
  | 'retracted'
  | 'quarantined'
  | 'invalidated';

export const VALID_CLAIM_STATUS_TRANSITIONS: Readonly<Record<ClaimStatus, readonly ClaimStatus[]>> = {
  candidate: ['asserted', 'third_party_claim', 'disputed', 'quarantined', 'superseded', 'retracted', 'invalidated'],
  asserted: ['disputed', 'superseded', 'retracted', 'invalidated'],
  third_party_claim: ['asserted', 'disputed', 'superseded', 'retracted', 'invalidated'],
  disputed: ['asserted', 'superseded', 'retracted', 'invalidated'],
  quarantined: ['asserted', 'disputed', 'retracted', 'invalidated'],
  superseded: ['invalidated', 'retracted'],
  retracted: ['invalidated'],
  invalidated: [],
};

export function canTransitionClaimStatus(from: ClaimStatus, to: ClaimStatus): boolean {
  if (from === to) return true;
  return VALID_CLAIM_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
}

export type ClaimObject =
  | { type: 'entity'; value: string }
  | { type: 'string'; value: string }
  | { type: 'number'; value: number }
  | { type: 'bool'; value: boolean }
  | { type: 'date'; value: string };

export interface EvidenceRef {
  eventId: string;
  /** Verbatim text the proposal quoted; kept for audit and re-verification. */
  quote?: string;
  /** Character span inside the event's text; required for extracted claims. */
  start?: number;
  end?: number;
}

export interface Claim {
  id: string;
  userId: string;
  scopeId: string;
  subjectId: string;
  predicate: string;
  /** Optional facet that makes a many-valued predicate act as one slot ("indentation"). */
  slot?: string;
  object: ClaimObject;
  objectText: string;
  claimant: Principal;
  polarity: boolean;
  evidence: EvidenceRef[];
  /**
   * Total evidence order: `[claimant event seq, span start, proposal index]`.
   * This is the deterministic tiebreaker inside one event and across
   * same-second messages; event time is never used as an order.
   */
  observedOrder: readonly [number, number, number];
  /** Earliest evidence event time; used for validity windows, not ordering. */
  observedAt: string;
  validFrom?: string;
  validTo?: string;
  recordedAt: string;
  expiredAt?: string;
  volatility: Volatility;
  confidence: number;
  /** Deterministic future-usefulness estimate in 0..1; drives retention and ranking. */
  importance?: number;
  /** Derived retention layer, maintained by curation. */
  tier?: MemoryTier;
  /** Event time of the most recent assertion or confirmation. */
  lastConfirmed?: string;
  /** How many times recall actually served this claim; a weak reinforcement signal. */
  recallCount?: number;
  trust: TrustLevel;
  status: ClaimStatus;
  supersededBy?: string;
  flags: { instructionLike?: boolean; sensitive?: boolean; pinned?: boolean; piiClass?: string };
  buildId: string;
  /** Beta posterior: which memories actually helped (utility learning). */
  utility: { alpha: number; beta: number };
  /** Semantic applicability, independent of storage/tenant scope. */
  applicability?: Applicability;
  /** Targeted activation suppression: changes retrieval, never truth. */
  suppression?: MemorySuppression;
  /** Lifecycle state maintained by curation/Dream. */
  lifecycle?: MemoryLifecycleState;
  /** Latest explainable aging evaluation. */
  aging?: ClaimAging;
  /** Separate dimensions (mirrors aging.dimensions for fast read paths). */
  dimensions?: MemoryDimensions;
  /** How many times injected into a prompt (exposure is not usefulness). */
  exposureCount?: number;
  /** How many times an outcome positively attributed to this claim. */
  usefulCount?: number;
  lastUsefulAt?: string;
  /** Version of the aging policy that last evaluated this row. */
  agingPolicyVersion?: string;
}

// ─── Derived layers ─────────────────────────────────────────────

export type ArtifactStage = 'hypothesis' | 'established' | 'retired';

export interface Belief {
  id: string;
  userId: string;
  scopeId: string;
  kind: 'profile' | 'preference' | 'project_state' | 'opinion' | 'relationship';
  statement: string;
  supportClaimIds: string[];
  counterClaimIds: string[];
  confidence: number;
  supportCount: number;
  firstSeen: string;
  lastConfirmed: string;
  stage: ArtifactStage;
  minority: boolean;
  /** Supported only by repeated assertion, with no independent observation. */
  assumed: boolean;
  trust: TrustLevel;
  buildId: string;
  /** Set by an audited cascade (forget) rather than by consolidation. */
  invalidated?: boolean;
}

export interface Procedure {
  id: string;
  userId: string;
  scopeId: string;
  name: string;
  triggerDesc: string;
  steps: string[];
  evidenceEpisodeIds: string[];
  successes: number;
  failures: number;
  corrections: number;
  stage: ArtifactStage;
  version: number;
  trust: TrustLevel;
  buildId: string;
  invalidated?: boolean;
}

export interface View {
  id: string;
  userId: string;
  scopeId: string;
  path: string;
  bodyMarkdown: string;
  citations: string[];
  tokenCount: number;
  trust: TrustLevel;
  buildId: string;
  /** User edits win over compiled text and are never silently rewritten. */
  userEdited: boolean;
  updatedAt: string;
  /** Semantic applicability: profile views are personal, project views scoped. */
  applicability?: Applicability;
}

export type BuildLayer = 'claims' | 'beliefs' | 'procedures' | 'views' | 'episode_gist' | 'patterns';

export interface BuildIdentity {
  id: string;
  userId: string;
  layer: BuildLayer;
  compilerVersion: string;
  policyVersionId: string;
  promptIds: Record<string, string>;
  modelIds: Record<string, string>;
  /** sha256 over sorted input ids + their content hashes + proposal digest. */
  inputDigest: string;
  status: 'candidate' | 'active' | 'retired' | 'failed';
  createdAt: string;
  promotedAt?: string;
}

// ─── Dream ──────────────────────────────────────────────────────

/**
 * A synthesised higher-order memory. Patterns are additive: they cite the claims
 * that produced them and never replace, merge or mutate those claims.
 */
export interface Pattern {
  id: string;
  userId: string;
  scopeId: string;
  /** Axis or predicate family the pattern generalises. */
  axis: string;
  statement: string;
  supportClaimIds: string[];
  /** Distinct evidence events behind the support; the independence measure. */
  supportEventIds: string[];
  sessions: number;
  confidence: number;
  trust: TrustLevel;
  buildId: string;
  createdAt: string;
  /** Set by an audited cascade (forget) or a rollback, never by synthesis. */
  invalidated?: boolean;
  /** Semantic applicability of the synthesized pattern. */
  applicability?: Applicability;
  /** Project anchors the pattern is restricted to, when project-scoped. */
  supportingProjects?: string[];
}

export type DreamJobStatus = 'pending' | 'scheduled' | 'running' | 'completed' | 'failed' | 'cancelled';

/**
 * Dream job lifecycle.
 *
 * `completed` and `cancelled` are final: a cycle that was cancelled must never
 * be reported as completed by a late-finishing worker, and a completed cycle is
 * immutable. `failed` stays retryable until the attempt ceiling is reached,
 * which is why it can re-enter `running`.
 */
export const TERMINAL_DREAM_JOB_STATUSES: ReadonlySet<DreamJobStatus> = new Set([
  'completed',
  'cancelled',
]);

export const VALID_DREAM_JOB_TRANSITIONS: Record<
  DreamJobStatus,
  readonly DreamJobStatus[]
> = {
  pending: ['scheduled', 'running', 'failed', 'cancelled'],
  scheduled: ['running', 'failed', 'cancelled'],
  running: ['completed', 'failed', 'cancelled'],
  failed: ['running', 'scheduled', 'cancelled'],
  completed: [],
  cancelled: [],
};

export function canTransitionDreamJobStatus(
  from: DreamJobStatus,
  to: DreamJobStatus,
): boolean {
  if (from === to) return true;
  const allowed = VALID_DREAM_JOB_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function transitionDreamJobStatus(
  job: Pick<DreamJob, 'status'>,
  to: DreamJobStatus,
): boolean {
  if (!canTransitionDreamJobStatus(job.status, to)) return false;
  job.status = to;
  return true;
}

export type DreamChangeKind =
  | 'merge'
  | 'supersede'
  | 'synthesis'
  | 'refine'
  | 'contradiction'
  | 'replay'
  | 'archive'
  | 'correct'
  | 'generalize';

export interface DreamChange {
  kind: DreamChangeKind;
  /** Claim or pattern the change produced or affected. */
  targetId: string;
  /** Human-readable before/after, or the rejected candidate's reason. */
  detail: string;
  evidenceClaimIds: string[];
  /** Audit fields (all optional so older stored jobs remain readable). */
  operation?: string;
  reason?: string;
  previousState?: string;
  proposedState?: string;
  confidence?: number;
  validatorOk?: boolean;
  policyVersion?: string;
  applied?: boolean;
  rollbackRef?: string;
}

export interface DreamAuditRecord {
  id: string;
  userId: string;
  jobId?: string;
  createdAt: string;
  operation: string;
  sourceMemoryIds: string[];
  supportingExperienceIds: string[];
  previousState?: string;
  proposedState?: string;
  reason: string;
  confidence?: number;
  validatorOk: boolean;
  policyVersion: string;
  applied: boolean;
  rollbackRef?: string;
}

export interface DreamSummary {
  merged: number;
  superseded: number;
  synthesized: number;
  refined: number;
  contradictions: number;
  rejected: number;
  /** Claims the cycle examined; the boundary the summary describes. */
  examined: number;
  changes: DreamChange[];
  rejectedReasons: string[];
  /** Number of new experiences replayed this cycle. */
  replayed?: number;
  /** Events already covered by a completed replay. */
  replayThroughSeq?: number;
}

/**
 * Durable Dream job. Lives in the same snapshot as memory, so it survives a tab
 * close on the browser path and a restart on the server path. `lease` is what
 * stops two workers (or two tabs) from running the same cycle.
 */
export interface DreamJob {
  id: string;
  userId: string;
  scopeId: string;
  status: DreamJobStatus;
  /** Why the job exists: scheduled cadence, user request, or post-commit. */
  trigger: 'schedule' | 'manual' | 'reconcile';
  attempts: number;
  maxAttempts: number;
  createdAt: string;
  scheduledFor: string;
  startedAt?: string;
  completedAt?: string;
  cancelledAt?: string;
  policyVersionId: string;
  /** Bumps when Dream thresholds or prompts change; part of the input digest. */
  configVersion: string;
  inputBoundary: {
    claims: number;
    journalSeq: number;
    /** sha256 over live claim ids + object text + status. */
    inputDigest: string;
  };
  /** Present while a worker holds the job. */
  lease?: { owner: string; expiresAt: string };
  summary?: DreamSummary;
  error?: string;
  /** Pattern build this run promoted; the rollback target. */
  buildId?: string;
}

export interface Trigger {
  id: string;
  userId: string;
  scopeId: string;
  condition: { intents?: string[]; entities?: string[]; notBefore?: string; notAfter?: string };
  action: { type: 'inject_note' | 'ask_user' | 'remind'; text: string };
  sourceEventId: string;
  status: 'armed' | 'fired' | 'expired' | 'cancelled';
  firedCount: number;
  expiresAt?: string;
}

// ─── Recall contract ────────────────────────────────────────────

export type LatencyClass = 'interactive' | 'standard' | 'deep';

/** What the caller is about to do; selects which memories are worth injecting. */
export type MemoryMode = 'chat' | 'coding' | 'writing' | 'study' | 'agent' | 'research';

export interface RecallRequest {
  userId: string;
  scopeIds: string[];
  sessionId?: string;
  query: { text: string; recentTurns?: { role: 'user' | 'assistant'; text: string }[] };
  mode?: MemoryMode;
  /**
   * Names of projects/technologies the current task touches. Kept for
   * compatibility; they are activation context, never a ranking weight.
   */
  projectHints?: string[];
  /** Authoritative activation context from the execution runtime. */
  activation?: Partial<MemoryActivationContext>;
  /** Event time to answer as of. Defaults to now. */
  asOf?: string;
  budgetTokens?: number;
  latency: LatencyClass;
  tools?: { name: string; sensitivity: 'none' | 'low' | 'high' }[];
  flags?: { incognito?: boolean };
}

export type RecallTier = 'T0' | 'T1' | 'T2' | 'T3';

export interface ContextItem {
  id: string;
  kind: 'belief' | 'claim' | 'episode' | 'procedure' | 'trigger' | 'view';
  section: string;
  trust: TrustLevel;
  citation: string;
  score: number;
  tokens: number;
  /** Facets that made this item a candidate; the app gate and "why" view read it. */
  axis?: string[];
  /** The rendered line, kept so callers can compose their own pack view. */
  text?: string;
  chosenBy: 'score' | 'exploration';
  /** Applicability decision that activated this item. */
  activatedBy?: string;
  /** Scope that admitted it. */
  applicability?: Applicability['scope'];
}

export interface ContextPack {
  traceId: string;
  policyVersionId: string;
  tier: RecallTier;
  asOf: string;
  rendered: string;
  tokens: number;
  cacheKey: { core: string };
  items: ContextItem[];
  gaps: string[];
  standingConstraints: string[];
}

export interface ActionDecision {
  decision: 'allow' | 'ask_user' | 'deny';
  reasons: string[];
  supportingClaimIds: string[];
}

export type CorrectOp =
  | { op: 'pin'; id: string }
  | { op: 'wrong'; id: string; note?: string }
  | { op: 'confirm'; id: string }
  | { op: 'edit'; id: string; value: string }
  | { op: 'delete'; id: string }
  | { op: 'edit_view'; path: string; newBody: string }
  | {
      op: 'suppress';
      id: string;
      /** task: this task only; project: this project; global: everywhere (explicit mention overrides). */
      scope: 'task' | 'project' | 'global';
      note?: string;
      /** Context project for a project-scoped suppression (e.g. AP-Chat). */
      project?: string;
      /** Task/conversation key for a task-scoped suppression. */
      context?: string;
      domain?: string;
    };

export type ForgetSelector =
  | { by: 'event'; ids: string[] }
  | { by: 'session'; sessionId: string }
  | { by: 'range'; from: string; to: string }
  | { by: 'entity'; entityId: string }
  | { by: 'query'; text: string };

export type InspectQuery = { id: string } | { why: string };

// ─── Telemetry ──────────────────────────────────────────────────

export type OutcomeSignal =
  | 'thumbs_up'
  | 'thumbs_down'
  | 'user_corrected'
  | 'memory_edited'
  | 're_asked'
  | 'abstained_then_supplied'
  | 'task_success'
  | 'task_fail'
  | 'memory_irrelevant'
  | 'user_confirmed';

/** The lifecycle stage a memory reached in one recall. */
export type MemoryRetrievalStage =
  | 'candidate'
  | 'eligible'
  | 'selected'
  | 'injected'
  | 'referenced'
  | 'positively_evaluated'
  | 'corrected_or_rejected';

export interface RecallRejection {
  id: string;
  kind: ContextItem['kind'] | 'raw_claim' | 'raw_belief' | 'raw_pattern' | 'raw_view' | 'raw_event';
  reason: string;
  code: string;
  stage: MemoryRetrievalStage;
}

export interface RecallTrace {
  id: string;
  userId: string;
  sessionId?: string;
  createdAt: string;
  query: string;
  asOf: string;
  tier: RecallTier;
  latencyMs: number;
  tokens: number;
  policyVersionId: string;
  /** Items that reached the prompt (stage: injected). */
  served: { kind: ContextItem['kind']; id: string; section: string; tokens: number; score: number }[];
  exploration?: { itemId: string; propensity: number };
  /** Stage counts: candidate retrieval is not injection. */
  stages?: { candidates: number; eligible: number; selected: number; injected: number };
  /** Why notable candidates were rejected, for explainability. */
  rejections?: RecallRejection[];
  /** Activation context used for this recall. */
  activation?: {
    activeProject?: string | null;
    activeProjects: string[];
    workspace?: string | null;
    repository?: string | null;
    source: string;
    mode: string;
  };
}

export interface Outcome {
  id: string;
  traceId: string;
  signal: OutcomeSignal;
  value: number;
  createdAt: string;
}
