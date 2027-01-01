/**
 * Ledger-first super-agent — shared domain types.
 *
 * The types follow docs/superagent.md and the original plan. They are
 * deliberately storage-agnostic: `Ledger` is the in-process implementation,
 * but every consumer depends on these shapes so a Postgres-backed store can
 * replace it without touching the workflows.
 */

export type Trust = 'trusted' | 'untrusted';

export type EffectClass = 'read' | 'sandbox' | 'compensable' | 'irreversible';

export const EFFECT_CLASS_ORDER: readonly EffectClass[] = [
  'read',
  'sandbox',
  'compensable',
  'irreversible',
] as const;

export function effectClassRank(value: EffectClass): number {
  return EFFECT_CLASS_ORDER.indexOf(value);
}

export function effectClassAtMost(value: EffectClass, limit: EffectClass): boolean {
  return effectClassRank(value) <= effectClassRank(limit);
}

export type CommitmentState =
  | 'proposed'
  | 'active'
  | 'waiting'
  | 'verifying'
  | 'awaiting_human'
  | 'delivered'
  | 'closed'
  | 'cancelled'
  | 'failed';

export const ACTIVE_STATES: readonly CommitmentState[] = [
  'active',
  'waiting',
  'verifying',
  'awaiting_human',
] as const;

export const TERMINAL_STATES: readonly CommitmentState[] = [
  'closed',
  'cancelled',
  'failed',
] as const;

export type PredicateType = 'exec' | 'evidence' | 'rubric' | 'human';

export interface Predicate {
  type: PredicateType;
  spec: Record<string, unknown>;
}

export interface Envelope {
  maxEffectClass: EffectClass;
  budgetUsd: number;
  budgetTokens: number;
  resources: string[];
  tools: string[];
}

export interface WakeCondition {
  type: 'event' | 'time' | 'predicate';
  spec: Record<string, unknown>;
}

/** A deterministic step a plan agent may execute. Never an instruction channel. */
export interface PlanStep {
  /** Tool name, or `note` / `done`. */
  tool: string;
  payload?: Record<string, unknown>;
  note?: string;
  resource?: string;
}

export interface Commitment {
  id: string;
  createdAt: number;
  ownerUser: string;
  title: string;
  intent: string;
  state: CommitmentState;
  predicate: Predicate;
  envelope: Envelope;
  wake: WakeCondition | null;
  priority: number;
  dueAt: number | null;
  parentId: string | null;
  originEvent: number | null;
  closedAt: number | null;
  version: number;
  /**
   * Optional deterministic plan. It exists so the product is runnable without
   * a configured model gateway; a model-backed advancer may ignore it.
   */
  plan?: PlanStep[];
}

export interface EventRecord {
  id: number;
  ts: number;
  source: string;
  actor: string | null;
  trust: Trust;
  kind: string;
  payload: Record<string, unknown>;
  dedupeKey: string | null;
}

export type CommitmentLogKind =
  | 'step'
  | 'tool_call'
  | 'tool_result'
  | 'note'
  | 'decision'
  | 'summary'
  | 'usage'
  | 'session'
  | 'error'
  | 'verification'
  | 'lease';

export interface CommitmentLogEntry {
  id: number;
  commitmentId: string;
  ts: number;
  kind: CommitmentLogKind;
  payload: Record<string, unknown>;
}

export interface TriageRecord {
  id: number;
  ts: number;
  eventId: number | null;
  model: string;
  input: Record<string, unknown>;
  output: TriageOutput;
  alternatives: Array<{ action: TriageAction; confidence: number }>;
}

export type TriageAction = 'ignore' | 'answer' | 'promote' | 'advance' | 'ask';

export interface TriageOutput {
  action: TriageAction;
  commitmentId?: string | null;
  confidence: number;
  reason: string;
}

export interface WriteLease {
  resource: string;
  holder: string;
  expiresAt: number;
}

export interface Fact {
  id: number;
  subject: string;
  predicate: string;
  object: unknown;
  validFrom: number;
  validTo: number | null;
  recordedAt: number;
  sourceEvent: number | null;
  evidenceId: number | null;
  trust: Trust;
  status: 'active' | 'superseded' | 'proposed' | 'rejected';
}

export interface Evidence {
  id: number;
  commitmentId: string;
  kind: 'tool_output' | 'test_result' | 'url' | 'file' | 'human_ack' | 'rubric';
  uri: string;
  sha256: string | null;
  summary: string | null;
  createdAt: number;
}

export type EffectStatus =
  | 'staged'
  | 'awaiting_decision'
  | 'committed'
  | 'rolled_back'
  | 'denied'
  | 'failed';

export interface Effect {
  id: number;
  commitmentId: string;
  grantId: string;
  tool: string;
  class: EffectClass;
  resource: string | null;
  payload: Record<string, unknown>;
  payloadHash: string;
  idempotencyKey: string;
  status: EffectStatus;
  stagedDiff: unknown;
  output: string | null;
  decisionId: string | null;
  createdAt: number;
  committedAt: number | null;
}

export interface GrantScope {
  tools: string[];
  resources: string[];
  maxEffectClass: EffectClass;
}

export interface GrantBudget {
  usd: number;
  tokens: number;
  calls: number;
}

export interface GrantUsage {
  usd: number;
  tokens: number;
  calls: number;
}

export interface Grant {
  id: string;
  commitmentId: string;
  parent: string | null;
  scope: GrantScope;
  budget: GrantBudget;
  used: GrantUsage;
  expiresAt: number;
  revokedAt: number | null;
}

export interface DecisionOption {
  id: string;
  label: string;
  consequence: string;
}

export interface DecisionCard {
  title: string;
  recommended: string;
  options: DecisionOption[];
  evidence: Array<{ label: string; uri: string }>;
  diff?: string;
  undo: string;
  deadline?: string | null;
  defaultIfNoReply: string | null;
}

export type DecisionKind = 'plan' | 'irreversible' | 'clarify' | 'promotion' | 'human';

export interface Decision {
  id: string;
  commitmentId: string | null;
  kind: DecisionKind;
  card: DecisionCard;
  payloadHash: string | null;
  status: 'open' | 'approved' | 'rejected' | 'expired';
  optionId: string | null;
  decidedBy: string | null;
  decidedAt: number | null;
  outcomeAfter: unknown;
  createdAt: number;
}

export type NotificationTier = 0 | 1 | 2 | 3 | 4;

export type NotificationReaction = 'opened' | 'acted' | 'dismissed' | 'not_useful';

export interface Notification {
  id: number;
  userId: string;
  channel: string;
  tier: NotificationTier;
  reason: string;
  commitmentId: string | null;
  sentAt: number;
  reaction: NotificationReaction | null;
  reactionTs: number | null;
  propensity: number;
  policyVersion: string;
}

export type TrustMode = 'ask' | 'guard' | 'auto';

export interface TrustLedgerRow {
  userId: string;
  actionClass: string;
  mode: TrustMode;
  verifiedOk: number;
  incidents: number;
  lastIncident: number | null;
  modelVersion: string;
  updatedAt: number;
}

export interface ModelUsage {
  model: string;
  family?: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export interface ToolCall {
  tool: string;
  payload: Record<string, unknown>;
  resource?: string;
  idempotencyKey?: string;
  /** Provenance of the payload; untrusted content taints an outbound call. */
  untrusted?: boolean;
}

export interface ToolDescriptor {
  name: string;
  class: EffectClass;
  description: string;
  available: boolean;
  maskReason?: string;
}

export interface AgentStep {
  note?: string;
  toolCall?: ToolCall;
  plan?: DecisionCard;
  wait?: WakeCondition;
  claimDone?: boolean;
  usage?: ModelUsage;
  reply?: string;
}

export interface AgentContext {
  commitment: Commitment;
  log: CommitmentLogEntry[];
  events: EventRecord[];
  tools: ToolDescriptor[];
  facts: Fact[];
  staticPrefix: string;
  userSnapshot: string;
  commitmentHeader: string;
  logSlice: string;
  volatileTail: string;
  estimatedTokens: number;
  cacheKeyPrefix: string;
  quarantined: boolean;
}

export interface AdvancerAgent {
  name: string;
  family: string;
  step(context: AgentContext): Promise<AgentStep>;
}

export interface TriageModel {
  name: string;
  triage(input: {
    event: EventRecord;
    active: Commitment[];
    sourcePolicy: string;
  }): Promise<{ output: TriageOutput; alternatives: Array<{ action: TriageAction; confidence: number }> }>;
}

export interface PredicateResult {
  ok: boolean;
  evidence: Array<{
    kind: Evidence['kind'];
    uri: string;
    sha256?: string | null;
    summary?: string | null;
  }>;
  needsHuman?: boolean;
  detail?: string;
}

export interface GuardVerdict {
  verdict: 'allow' | 'deny' | 'escalate';
  reason: string;
}

export const SUPERPAGENT_POLICY_VERSION = 'superagent/v1';
