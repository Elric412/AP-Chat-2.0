import { estimateTokens } from '../lib/token-accounting';
import { FALLBACK_CONTEXT_WINDOW } from './limits';

/**
 * Model-aware context accounting (P1).
 *
 * One snapshot per request. It names every source, its token cost and how that
 * cost was obtained. Three rules keep the numbers truthful:
 *
 * - A provider-reported count is `exact`; a local character estimate is
 *   `estimated`; a modality whose tokenizer is not local is `unknown`.
 * - Cache-read tokens are a subset of billed input. They are reported once and
 *   never added to the input total.
 * - The usable window is the tightest of the input/context limits, minus the
 *   output/reasoning reserve and a safety margin.
 *
 * Compaction is not a fix for a fixed prefix that already fills the window.
 * `diagnosePressure` says which problem the request actually has.
 */

export type AccountingMethod = 'exact' | 'estimated' | 'unknown';

export type ContextSourceKind =
  | 'system'
  | 'developer'
  | 'profile'
  | 'instructions'
  | 'plugin-prompt'
  | 'plugin-tools'
  | 'history'
  | 'tool-results'
  | 'tool-schemas'
  | 'skill-metadata'
  | 'skill-body'
  | 'memory'
  | 'attachments'
  | 'multimodal'
  | 'user-request'
  | 'workspace-state'
  | 'summary';

export interface ContextSource {
  readonly id: string;
  readonly kind: ContextSourceKind;
  readonly tokens: number;
  readonly method: AccountingMethod;
  /** Optional provenance phrase safe to show; never raw prompt text. */
  readonly note?: string;
  /** Lower bound for a source whose tokens are not locally measurable. */
  readonly conservativeFloor?: number;
}

export interface ContextLimits {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly contextTokens: number | null;
}

export interface UsageReport {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Provider-reported cached input tokens; already included in inputTokens. */
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
}

export interface ContextAccountingInput {
  readonly sessionId: string;
  readonly branchId: string;
  readonly leafId: string;
  readonly epoch: number;
  readonly modelKey: string;
  readonly limits: ContextLimits;
  readonly sources: readonly ContextSource[];
  readonly reserveTokens: number;
  readonly safetyFraction?: number;
  readonly reportedUsage?: UsageReport | null;
  readonly promptFingerprint: string;
  readonly toolsetFingerprint: string;
}

export interface ContextAccounting {
  readonly sessionId: string;
  readonly branchId: string;
  readonly leafId: string;
  readonly epoch: number;
  readonly modelKey: string;
  readonly limits: ContextLimits;
  readonly usableWindow: number;
  /** Estimated/known total of all listed sources. */
  readonly totalTokens: number;
  readonly totalMethod: AccountingMethod;
  readonly byKind: Readonly<Record<ContextSourceKind, number>>;
  readonly reserveTokens: number;
  readonly safetyTokens: number;
  readonly pressure: number;
  readonly reportedUsage: UsageReport | null;
  readonly promptFingerprint: string;
  readonly toolsetFingerprint: string;
  readonly warnings: readonly string[];
}

/** A fraction of the usable window held back from proactive compaction. */
export const DEFAULT_SAFETY_FRACTION = 0.05;

/**
 * A source with no local tokenizer still consumes real tokens. Charging it a
 * conservative floor keeps it from being counted as free; the warning that
 * accompanies it says the number is a bound, not a measurement.
 */
export const CONSERVATIVE_UNKNOWN_SOURCE_TOKENS = 512;

/** The tightest input/context limit, resolved by the shared limits module. */
function effectiveLimit(limits: ContextLimits): number {
  const candidates = [limits.inputTokens, limits.contextTokens].filter(
    (value): value is number => typeof value === 'number' && value > 0,
  );
  return candidates.length > 0 ? Math.min(...candidates) : FALLBACK_CONTEXT_WINDOW;
}

export function usableWindow(
  limits: ContextLimits,
  reserveTokens: number,
  safetyFraction = DEFAULT_SAFETY_FRACTION,
): number {
  const limit = effectiveLimit(limits);
  const safety = Math.ceil(limit * Math.max(0, Math.min(safetyFraction, 0.5)));
  return Math.max(0, limit - reserveTokens - safety);
}

const KIND_ORDER: readonly ContextSourceKind[] = [
  'system',
  'developer',
  'profile',
  'instructions',
  'plugin-prompt',
  'plugin-tools',
  'tool-schemas',
  'skill-metadata',
  'skill-body',
  'memory',
  'history',
  'tool-results',
  'attachments',
  'multimodal',
  'user-request',
  'workspace-state',
  'summary',
];

export function accountContext(input: ContextAccountingInput): ContextAccounting {
  const safetyFraction = input.safetyFraction ?? DEFAULT_SAFETY_FRACTION;
  const limit = effectiveLimit(input.limits);
  const safetyTokens = Math.ceil(limit * safetyFraction);
  const usable = usableWindow(input.limits, input.reserveTokens, safetyFraction);

  const byKind = Object.fromEntries(KIND_ORDER.map((kind) => [kind, 0])) as Record<ContextSourceKind, number>;
  const warnings: string[] = [];
  let total = 0;
  let anyEstimated = false;
  let anyUnknown = false;
  for (const source of input.sources) {
    if (!Number.isFinite(source.tokens) || source.tokens < 0) {
      anyUnknown = true;
      warnings.push(`${source.id}: invalid token count ignored.`);
      continue;
    }
    if (source.method === 'unknown') {
      // Unknown is never zero. Use the caller's bound when it has one, else a
      // conservative floor, and say that the number is a lower bound.
      anyUnknown = true;
      const charged = Math.max(source.tokens, source.conservativeFloor ?? CONSERVATIVE_UNKNOWN_SOURCE_TOKENS);
      warnings.push(`${source.id}: token cost of this ${source.kind} source is not locally measurable; charged a conservative ${charged}-token bound.`);
      byKind[source.kind] += charged;
      total += charged;
      continue;
    }
    if (source.method === 'estimated') anyEstimated = true;
    byKind[source.kind] += source.tokens;
    total += source.tokens;
  }

  const usage = input.reportedUsage ?? null;
  if (limit === FALLBACK_CONTEXT_WINDOW && input.limits.inputTokens === null && input.limits.contextTokens === null) {
    warnings.push(`model ${input.modelKey} has no known limit; a conservative ${FALLBACK_CONTEXT_WINDOW}-token window is assumed.`);
  }
  if (usage && usage.cacheReadTokens !== undefined && usage.cacheReadTokens > usage.inputTokens) {
    warnings.push('cache-read tokens exceed input tokens; provider usage looks inconsistent.');
  }

  const pressure = usable === 0 ? 1 : total / usable;
  return Object.freeze({
    sessionId: input.sessionId,
    branchId: input.branchId,
    leafId: input.leafId,
    epoch: input.epoch,
    modelKey: input.modelKey,
    limits: input.limits,
    usableWindow: usable,
    totalTokens: total,
    totalMethod: anyUnknown ? 'unknown' : anyEstimated ? 'estimated' : 'exact',
    byKind: Object.freeze(byKind),
    reserveTokens: input.reserveTokens,
    safetyTokens,
    pressure,
    reportedUsage: usage,
    promptFingerprint: input.promptFingerprint,
    toolsetFingerprint: input.toolsetFingerprint,
    warnings: Object.freeze(warnings),
  });
}

export type PressureDiagnosis =
  | { kind: 'ok'; headroomTokens: number }
  | { kind: 'history'; headroomTokens: number; suggestion: 'compact-history'; dominant?: ContextSourceKind }
  | { kind: 'tool-output'; headroomTokens: number; suggestion: 'archive-tool-outputs'; dominant?: ContextSourceKind }
  | { kind: 'fixed-prefix'; fixedTokens: number; headroomTokens: number; suggestion: 'reduce-disclosure'; dominant?: ContextSourceKind }
  | { kind: 'window-too-small'; fixedTokens: number; suggestion: 'choose-larger-model'; dominant?: ContextSourceKind };

export interface PressureSourceShare {
  kind: ContextSourceKind;
  tokens: number;
  share: number;
}

/**
 * Decide what to do about pressure. History compaction is suggested only when
 * the fixed prefix leaves room for a conversation; otherwise the request needs
 * less disclosure or a larger model, and repeated summarisation will not help.
 */
export function diagnosePressure(
  accounting: ContextAccounting,
  fixedShareLimit = 0.6,
): PressureDiagnosis {
  const headroom = accounting.usableWindow - accounting.totalTokens;
  if (headroom >= 0) return { kind: 'ok', headroomTokens: headroom };
  const fixed = accounting.byKind['system']
    + accounting.byKind.developer
    + accounting.byKind['profile']
    + accounting.byKind.instructions
    + accounting.byKind['plugin-prompt']
    + accounting.byKind['tool-schemas']
    + accounting.byKind['plugin-tools']
    + accounting.byKind['skill-metadata'];
  const shares = pressureSourceShares(accounting);
  const dominant = shares[0]?.kind;
  const fixedShare = accounting.usableWindow === 0 ? 1 : fixed / accounting.usableWindow;
  if (fixedShare >= fixedShareLimit) {
    const windowTooSmall = fixed >= accounting.usableWindow;
    return windowTooSmall
      ? { kind: 'window-too-small', fixedTokens: fixed, suggestion: 'choose-larger-model', dominant }
      : { kind: 'fixed-prefix', fixedTokens: fixed, headroomTokens: headroom, suggestion: 'reduce-disclosure', dominant };
  }
  const toolResults = accounting.byKind['tool-results'];
  const history = accounting.byKind.history;
  if (toolResults > 0 && toolResults >= history * 0.6) {
    return { kind: 'tool-output', headroomTokens: headroom, suggestion: 'archive-tool-outputs', dominant: 'tool-results' };
  }
  return { kind: 'history', headroomTokens: headroom, suggestion: 'compact-history', dominant };
}

/** Sources sorted by token share, excluding fixed instructions only if asked. */
export function pressureSourceShares(accounting: ContextAccounting): PressureSourceShare[] {
  const total = Math.max(1, accounting.totalTokens);
  return KIND_ORDER.map((kind) => ({
    kind,
    tokens: accounting.byKind[kind] ?? 0,
    share: (accounting.byKind[kind] ?? 0) / total,
  }))
    .filter((entry) => entry.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || a.kind.localeCompare(b.kind));
}

/** Build an estimated source from text; provider-reported usage replaces it when available. */
export function textContextSource(
  id: string,
  kind: ContextSourceKind,
  text: string,
  note?: string,
): ContextSource {
  return {
    id,
    kind,
    tokens: estimateTokens(text),
    method: 'estimated',
    ...(note ? { note } : {}),
  };
}

/** Build an unknown-cost source with a conservative floor (attachments, opaque media). */
export function boundedUnknownSource(
  id: string,
  kind: ContextSourceKind,
  floor = CONSERVATIVE_UNKNOWN_SOURCE_TOKENS,
  note?: string,
): ContextSource {
  return {
    id,
    kind,
    tokens: floor,
    method: 'unknown',
    conservativeFloor: floor,
    ...(note ? { note } : {}),
  };
}

/** Should a prepared summary start now, before the hard threshold? */
export function shouldPrepareCompaction(accounting: ContextAccounting, trigger = 0.7): boolean {
  return accounting.pressure >= trigger;
}

/** Billed input is the provider's input count; cache reads are already inside it. */
export function billedInputTokens(usage: UsageReport): number {
  return usage.inputTokens;
}

/**
 * Multimodal allowance by modality. These are bounded, conservative estimates —
 * provider encoders differ. A provider-reported count always replaces them.
 */
export function modalityTokenEstimate(kind: 'image' | 'audio' | 'video' | 'file', sizeBytes = 0): number {
  const megabytes = Math.max(0, sizeBytes) / 1_000_000;
  switch (kind) {
    case 'image':
      return 1_100;
    case 'audio':
      // Roughly 100 tokens per second; 1 MB of compressed audio is about a minute.
      return Math.max(64, Math.ceil(megabytes * 6_000));
    case 'video':
      return Math.max(512, Math.ceil(megabytes * 12_000));
    case 'file':
    default:
      return Math.max(256, Math.ceil(megabytes * 1_000));
  }
}

export const CONTEXT_SOURCE_KINDS = KIND_ORDER;
