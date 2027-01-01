/**
 * One authoritative compaction policy and lifecycle for every runtime.
 *
 * Browser chat, server chat, agent loop, research and swarm all call this
 * module to decide *whether* and *why* to compact. Strategies stay specialized
 * (history summarization, in-loop tool elision, archive retrieval), but the
 * thresholds, pressure diagnosis, overflow-once rule and thrash detection live
 * here so two surfaces cannot make contradictory decisions for the same
 * model and context state.
 */

import {
  diagnosePressure,
  pressureSourceShares,
  shouldPrepareCompaction,
  type ContextAccounting,
  type ContextSourceKind,
  type PressureDiagnosis,
} from './accounting';
import {
  isThrashing,
  overflowRecovery,
  type CompactionCandidate,
  type CompactionSummary,
  type OverflowAction,
} from './compaction';

export type CompactionTrigger = 'automatic' | 'manual' | 'overflow' | 'milestone' | 'prepared';

/** Margin added to the model output budget when deriving a reserve. */
export const OUTPUT_RESERVE_SAFETY_TOKENS = 2_048;
/** Ceiling on the derived reserve as a share of the context window. */
export const MAX_OUTPUT_RESERVE_WINDOW_RATIO = 0.25;
/** Hard ceiling on any reserve as a share of the context window. */
export const MAX_COMPACTION_RESERVE_WINDOW_RATIO = 0.5;
/** Answer headroom below which a request should prepare context first. */
export const MIN_REQUEST_OUTPUT_TOKENS = 4_096;

export interface CompactionPolicy {
  version: 2;
  /** Pressure at which background preparation starts. */
  prepareAt: number;
  /** Pressure at which an automatic compaction applies at a safe boundary. */
  compactAt: number;
  /** Pressure treated as hard even before provider overflow. */
  hardAt: number;
  keepRecentMessages: number;
  maxSummaryTokens: number;
  /** Minimum answer room the next request needs, in tokens. */
  outputRoomFloorTokens: number;
  /** Tool output above this character count is archived instead of inlined. */
  archiveToolThresholdChars: number;
  /** A re-summary that shrinks less than this fraction is thrashing. */
  minReductionRatio: number;
  overflowMode: 'once';
}

export interface CompactionPolicyOverrides {
  prepareAt?: number;
  compactAt?: number;
  hardAt?: number;
  keepRecentMessages?: number;
  maxSummaryTokens?: number;
  outputRoomFloorTokens?: number;
  archiveToolThresholdChars?: number;
  minReductionRatio?: number;
}

/**
 * Derive a reserve from the model's output budget when none is configured.
 * Unknown windows return undefined so callers keep their static default.
 */
export function deriveReserveTokens(model: { contextWindow: number; maxTokens: number }): number | undefined {
  if (!Number.isFinite(model.contextWindow) || model.contextWindow <= 0) return undefined;
  const windowCap = Math.floor(model.contextWindow * MAX_OUTPUT_RESERVE_WINDOW_RATIO);
  if (windowCap < 1) return undefined;
  const outputBudget = Number.isFinite(model.maxTokens) ? Math.max(0, model.maxTokens) : 0;
  return Math.max(1, Math.min(outputBudget + OUTPUT_RESERVE_SAFETY_TOKENS, windowCap));
}

/** Cap any reserve so the compaction threshold stays reachable. */
export function clampReserveTokensToWindow(reserveTokens: number, contextWindow: number): number {
  if (!Number.isFinite(reserveTokens) || reserveTokens < 0) return 0;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return reserveTokens;
  const cap = Math.max(1, Math.floor(contextWindow * MAX_COMPACTION_RESERVE_WINDOW_RATIO));
  return Math.min(reserveTokens, cap);
}

export function resolveReserveTokens(input: {
  contextWindow: number;
  maxTokens?: number;
  configuredReserveTokens?: number;
}): number {
  const effectiveWindow = Number.isFinite(input.contextWindow) && input.contextWindow > 0
    ? input.contextWindow
    : 0;
  if (effectiveWindow === 0) return Math.max(0, Math.trunc(input.configuredReserveTokens ?? 0));
  const raw = input.configuredReserveTokens
    ?? deriveReserveTokens({ contextWindow: effectiveWindow, maxTokens: input.maxTokens ?? 0 })
    ?? 0;
  return clampReserveTokensToWindow(Math.max(0, Math.trunc(raw)), effectiveWindow);
}

/**
 * True when the request would have less answer room than the floor.
 * When `minCompactedTokens` is given, firing also requires that compaction can
 * actually restore the floor; otherwise the session would compact every turn.
 */
export function outputRoomBelowFloor(args: {
  contextTokens: number;
  contextWindow: number;
  floorTokens?: number;
  minCompactedTokens?: number;
}): boolean {
  if (!Number.isFinite(args.contextWindow) || args.contextWindow <= 0) return false;
  const floor = args.floorTokens ?? MIN_REQUEST_OUTPUT_TOKENS;
  const available = args.contextWindow - args.contextTokens;
  if (available >= floor) return false;
  if (args.minCompactedTokens !== undefined) {
    const restored = args.contextWindow - Math.max(0, args.minCompactedTokens);
    if (restored < floor) return false;
  }
  return true;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function keepRecentForWindow(usableWindow: number): number {
  if (usableWindow <= 12_000) return 3;
  if (usableWindow <= 32_000) return 4;
  if (usableWindow <= 100_000) return 6;
  return 8;
}

/** Derive thresholds from the actual usable window, never one global constant. */
export function resolveCompactionPolicy(
  accounting: Pick<ContextAccounting, 'usableWindow'>,
  overrides: CompactionPolicyOverrides = {},
): CompactionPolicy {
  const window = Math.max(1_000, accounting.usableWindow);
  const keepRecentMessages = clamp(
    Math.floor(overrides.keepRecentMessages ?? keepRecentForWindow(window)),
    2,
    24,
  );
  const maxSummaryTokens = clamp(
    Math.floor(overrides.maxSummaryTokens ?? clamp(Math.floor(window * 0.05), 160, 2_048)),
    64,
    4_096,
  );
  const prepareAt = clamp(overrides.prepareAt ?? 0.7, 0.2, 0.95);
  const compactAt = clamp(overrides.compactAt ?? Math.max(prepareAt + 0.05, 0.85), prepareAt, 0.99);
  const hardAt = clamp(overrides.hardAt ?? Math.max(compactAt + 0.03, 0.95), compactAt, 1);
  return {
    version: 2,
    prepareAt,
    compactAt,
    hardAt,
    keepRecentMessages,
    maxSummaryTokens,
    outputRoomFloorTokens: Math.max(
      256,
      Math.floor(overrides.outputRoomFloorTokens ?? MIN_REQUEST_OUTPUT_TOKENS),
    ),
    archiveToolThresholdChars: Math.max(1_500, Math.floor(overrides.archiveToolThresholdChars ?? 8_000)),
    minReductionRatio: clamp(overrides.minReductionRatio ?? 0.1, 0.01, 0.9),
    overflowMode: 'once',
  };
}

export type CompactionDecision =
  | { action: 'none'; reason: string; diagnosis: PressureDiagnosis; policy: CompactionPolicy }
  | { action: 'prepare'; reason: string; diagnosis: PressureDiagnosis; policy: CompactionPolicy }
  | {
      action: 'compact';
      reason: string;
      trigger: CompactionTrigger;
      diagnosis: PressureDiagnosis;
      policy: CompactionPolicy;
    }
  | {
      action: 'reduce-disclosure';
      reason: string;
      dominant: ContextSourceKind | undefined;
      diagnosis: PressureDiagnosis;
      policy: CompactionPolicy;
    }
  | { action: 'choose-larger-model'; reason: string; diagnosis: PressureDiagnosis; policy: CompactionPolicy };

export interface CompactionDecisionInput {
  accounting: ContextAccounting;
  policy?: CompactionPolicy;
  policyOverrides?: CompactionPolicyOverrides;
  /** Explicit user action, milestone trigger, or provider overflow signal. */
  trigger?: CompactionTrigger;
  /** Overrides pressure checks for manual compaction. */
  force?: boolean;
}

export function decideCompaction(input: CompactionDecisionInput): CompactionDecision {
  const policy = input.policy ?? resolveCompactionPolicy(input.accounting, input.policyOverrides);
  const diagnosis = diagnosePressure(input.accounting);
  const trigger = input.trigger ?? 'automatic';

  if (input.force || trigger === 'manual' || trigger === 'milestone') {
    if (diagnosis.kind === 'window-too-small') {
      return {
        action: 'choose-larger-model',
        reason: 'The fixed prompt and toolset already fill the usable window; compaction cannot free space.',
        diagnosis,
        policy,
      };
    }
    return {
      action: 'compact',
      reason: trigger === 'manual' ? 'Manual compaction requested.' : 'Compaction requested at a safe task milestone.',
      trigger,
      diagnosis,
      policy,
    };
  }

  if (trigger === 'overflow') {
    return {
      action: 'compact',
      reason: 'Provider reported a context-length error; one bounded compaction and retry.',
      trigger,
      diagnosis,
      policy,
    };
  }

  if (diagnosis.kind === 'window-too-small') {
    return {
      action: 'choose-larger-model',
      reason: 'The fixed prompt and toolset leave no room for conversation history.',
      diagnosis,
      policy,
    };
  }
  if (diagnosis.kind === 'fixed-prefix') {
    return {
      action: 'reduce-disclosure',
      reason: 'Most of the usable window is fixed instructions, tool schemas or plugin/skill disclosure. Summarising history would not help.',
      dominant: diagnosis.dominant ?? pressureSourceShares(input.accounting)[0]?.kind,
      diagnosis,
      policy,
    };
  }

  const window = input.accounting.usableWindow + input.accounting.reserveTokens + input.accounting.safetyTokens;
  const movableTokens = input.accounting.byKind.history + input.accounting.byKind['tool-results'];
  const answerRoom = window - input.accounting.totalTokens;
  const floor = policy.outputRoomFloorTokens;
  if (
    answerRoom < floor
    && movableTokens >= floor - Math.max(0, answerRoom)
    && outputRoomBelowFloor({
      contextTokens: input.accounting.totalTokens,
      contextWindow: window,
      floorTokens: floor,
    })
  ) {
    return {
      action: 'compact',
      reason: `Answer headroom (${Math.max(0, answerRoom)} tokens) is below the ${floor}-token floor; compact history to restore reply room.`,
      trigger: 'automatic',
      diagnosis,
      policy,
    };
  }

  const pressure = input.accounting.pressure;
  if (diagnosis.kind === 'history' || diagnosis.kind === 'tool-output' || pressure >= policy.compactAt) {
    return {
      action: 'compact',
      reason: diagnosis.kind === 'tool-output'
        ? 'Large tool outputs dominate the context; archive them and compact at the next safe boundary.'
        : diagnosis.kind === 'history'
          ? 'History exceeds the usable window; compact before the next request.'
          : 'Context pressure reached the compaction threshold.',
      trigger: 'automatic',
      diagnosis,
      policy,
    };
  }
  if (shouldPrepareCompaction(input.accounting, policy.prepareAt)) {
    return {
      action: 'prepare',
      reason: 'Context pressure reached the proactive preparation threshold.',
      diagnosis,
      policy,
    };
  }
  return {
    action: 'none',
    reason: 'Context is within the proactive threshold.',
    diagnosis,
    policy,
  };
}

export interface CompactionBoundaryInput {
  /** A streaming model response is unfinished. */
  streaming?: boolean;
  /** Tool calls whose results have not arrived yet. */
  openToolCallIds?: readonly string[];
  /** Pending approval blocks the turn's next model request. */
  awaitingApproval?: boolean;
}

export interface CompactionBoundaryResult {
  safe: boolean;
  reasons: string[];
}

/**
 * Compaction only at a structurally complete boundary. A tool call without its
 * result or a half-streamed assistant message is never compacted.
 */
export function checkCompactionBoundary(input: CompactionBoundaryInput): CompactionBoundaryResult {
  const reasons: string[] = [];
  if (input.streaming) reasons.push('a streaming response is still in progress');
  if (input.openToolCallIds && input.openToolCallIds.length > 0) {
    reasons.push(`${input.openToolCallIds.length} tool call(s) have no result yet`);
  }
  if (input.awaitingApproval) {
    reasons.push('a tool call is awaiting approval; reconcile it before compacting');
  }
  return { safe: reasons.length === 0, reasons };
}

export interface CompactionLifecycleSession {
  /** True after a compaction already ran for the current overflow episode. */
  overflowCompacted: boolean;
  summaryTokens: number[];
  consecutiveFailures: number;
  thrashDetected: boolean;
  lastCompactedAt?: number;
}

/**
 * Per-session lifecycle bookkeeping: overflow retry is bounded to one attempt
 * per request, and repeated summaries that barely shrink are flagged.
 */
export class CompactionLifecycleTracker {
  private readonly sessions = new Map<string, CompactionLifecycleSession>();

  session(sessionId: string): CompactionLifecycleSession {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { overflowCompacted: false, summaryTokens: [], consecutiveFailures: 0, thrashDetected: false };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  /** Call when a new user request begins; a new request gets one overflow retry. */
  beginRequest(sessionId: string): void {
    const state = this.session(sessionId);
    state.overflowCompacted = false;
  }

  previewOverflow(sessionId: string, headroomAfterCompaction: number): OverflowAction {
    const state = this.session(sessionId);
    return overflowRecovery({
      alreadyCompacted: state.overflowCompacted,
      headroomAfterCompaction,
    });
  }

  /** Record a successful compaction; returns whether it is thrashing. */
  recordCompaction(
    sessionId: string,
    input: {
      trigger?: CompactionTrigger;
      tokensBefore: number;
      tokensAfter: number;
      summaryTokens: number;
    },
  ): { thrashing: boolean; reductionRatio: number } {
    const state = this.session(sessionId);
    const thrashing = isThrashing(state.summaryTokens, input.tokensAfter);
    const reductionRatio = input.tokensBefore > 0
      ? Math.max(0, (input.tokensBefore - input.tokensAfter) / input.tokensBefore)
      : 0;
    state.thrashDetected = thrashing && reductionRatio < 0.1;
    state.summaryTokens.push(input.tokensAfter);
    if (state.summaryTokens.length > 20) state.summaryTokens.splice(0, state.summaryTokens.length - 20);
    state.consecutiveFailures = 0;
    state.lastCompactedAt = Date.now();
    if (input.trigger === 'overflow') state.overflowCompacted = true;
    return { thrashing: state.thrashDetected, reductionRatio };
  }

  recordFailure(sessionId: string): void {
    const state = this.session(sessionId);
    state.consecutiveFailures += 1;
  }

  reset(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

export const compactionLifecycle = new CompactionLifecycleTracker();

export interface CompactionReport {
  sessionId: string;
  branchId: string;
  leafId: string;
  epoch: number;
  at: number;
  trigger: CompactionTrigger;
  status: 'applied' | 'prepared' | 'rejected' | 'failed' | 'skipped';
  modelKey: string;
  providerId?: string;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  summaryTokens: number;
  summaryCostTokens?: number;
  summaryCostUsd?: number;
  preservedMessageCount: number;
  archivedMessageCount: number;
  archiveId?: string;
  archivedEntryIds?: string[];
  summaryPreview: string;
  validationOk: boolean;
  validationIssues?: string[];
  failureReason?: string;
  headroomAfter: number;
  thrashing?: boolean;
  focusInstructions?: string[];
  pluginGeneration?: string;
  nativeAdapter?: string;
  candidateId?: string;
}

export function buildCompactionReport(input: {
  candidate?: CompactionCandidate;
  summary?: CompactionSummary;
  sessionId: string;
  branchId: string;
  leafId: string;
  epoch: number;
  trigger: CompactionTrigger;
  status: CompactionReport['status'];
  modelKey: string;
  providerId?: string;
  tokensBefore: number;
  tokensAfter: number;
  preservedMessageCount: number;
  archivedMessageCount: number;
  headroomAfter: number;
  validationOk: boolean;
  validationIssues?: readonly string[];
  failureReason?: string;
  archiveId?: string;
  archivedEntryIds?: readonly string[];
  summaryCostTokens?: number;
  summaryCostUsd?: number;
  thrashing?: boolean;
  focusInstructions?: readonly string[];
  pluginGeneration?: string;
  now?: number;
}): CompactionReport {
  const summary = input.summary ?? input.candidate?.summary;
  const preview = summary
    ? summary.objective.slice(0, 240) + (summary.nextActions.length > 0 ? ` · Next: ${summary.nextActions.slice(0, 3).join('; ')}` : '')
    : '';
  const tokensSaved = Math.max(0, input.tokensBefore - input.tokensAfter);
  const summaryTokens =
    input.candidate?.summaryTokens ??
    (summary ? Math.ceil(JSON.stringify(summary).length / 4) : 0);
  return {
    sessionId: input.sessionId,
    branchId: input.branchId,
    leafId: input.leafId,
    epoch: input.epoch,
    at: input.now ?? Date.now(),
    trigger: input.trigger,
    status: input.status,
    modelKey: input.modelKey,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    tokensBefore: input.tokensBefore,
    tokensAfter: input.tokensAfter,
    tokensSaved,
    summaryTokens,
    ...(input.summaryCostTokens !== undefined ? { summaryCostTokens: input.summaryCostTokens } : {}),
    ...(input.summaryCostUsd !== undefined ? { summaryCostUsd: input.summaryCostUsd } : {}),
    preservedMessageCount: input.preservedMessageCount,
    archivedMessageCount: input.archivedMessageCount,
    ...(input.archiveId ? { archiveId: input.archiveId } : {}),
    ...(input.archivedEntryIds ? { archivedEntryIds: [...input.archivedEntryIds] } : {}),
    summaryPreview: preview,
    validationOk: input.validationOk,
    ...(input.validationIssues && input.validationIssues.length > 0
      ? { validationIssues: [...input.validationIssues] }
      : {}),
    ...(input.failureReason ? { failureReason: input.failureReason } : {}),
    headroomAfter: input.headroomAfter,
    ...(input.thrashing !== undefined ? { thrashing: input.thrashing } : {}),
    ...(input.focusInstructions && input.focusInstructions.length > 0
      ? { focusInstructions: [...input.focusInstructions] }
      : {}),
    ...(input.pluginGeneration ? { pluginGeneration: input.pluginGeneration } : {}),
    ...(input.candidate?.nativeState?.adapter ? { nativeAdapter: input.candidate.nativeState.adapter } : {}),
    ...(input.candidate ? { candidateId: input.candidate.id } : {}),
  };
}

/** True when compaction cannot help because fixed context dominates. */
export function diagnosisNeedsNonCompactionFix(diagnosis: PressureDiagnosis): boolean {
  return diagnosis.kind === 'fixed-prefix' || diagnosis.kind === 'window-too-small';
}

/**
 * Context epoch per session. A compaction application advances the epoch so a
 * candidate prepared before it can never be applied after it. The map is
 * process-local: after a reload candidates fail closed (the epoch mismatch
 * rejects them) instead of being replayed into a context we cannot verify.
 */
const contextEpochs = new Map<string, number>();

export function currentContextEpoch(sessionId: string): number {
  return contextEpochs.get(sessionId) ?? 0;
}

export function advanceContextEpoch(sessionId: string): number {
  const next = (contextEpochs.get(sessionId) ?? 0) + 1;
  contextEpochs.set(sessionId, next);
  return next;
}

export function resetContextEpochsForTests(): void {
  contextEpochs.clear();
}
