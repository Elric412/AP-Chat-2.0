/**
 * Prepared-compaction lifecycle.
 *
 * A summary is prepared in the background *before* the window is full, then
 * held as a candidate. At the boundary the caller asks for the candidate; it is
 * returned only if every binding still matches. Preparation is single-flight
 * and TTL-bounded, so a busy session cannot spawn overlapping summaries and a
 * stale one is discarded instead of applied.
 */

import {
  validateCandidate,
  type CompactionCandidate,
  type CompactionCandidateMetrics,
  type CompactionContextState,
  type CompactionSummary,
  type IntegrityReport,
  type ProviderNativeCompactionState,
} from './compaction';
import { diagnosePressure, shouldPrepareCompaction, type ContextAccounting } from './accounting';

export interface PreparedCompactionStore {
  save(candidate: CompactionCandidate): Promise<void>;
  load(sessionId: string): Promise<readonly CompactionCandidate[]>;
  remove(candidateId: string): Promise<void>;
}

export interface PrepareCompactionInput {
  readonly sessionId: string;
  readonly state: CompactionContextState;
  readonly accounting: ContextAccounting;
  readonly candidateId: string;
  readonly modelKey: string;
  readonly coveredThroughEntryId: string;
  readonly summarize: () => Promise<{ summary: CompactionSummary; summaryTokens: number }>;
  readonly now?: number;
  readonly providerId?: string;
  readonly coveredEntryIds?: readonly string[];
  readonly focusInstructions?: readonly string[];
  readonly integrity?: IntegrityReport;
  readonly metrics?: CompactionCandidateMetrics;
  readonly nativeState?: ProviderNativeCompactionState | null;
  readonly archiveIds?: readonly string[];
}

export interface PreparedCompactionSchedulerOptions {
  readonly store: PreparedCompactionStore;
  /** Minimum time between two background preparations for one session. */
  readonly minIntervalMs?: number;
  /** A candidate older than this is never applied. */
  readonly ttlMs?: number;
  /** Pressure at which preparation starts. */
  readonly trigger?: number;
}

const DEFAULT_TTL_MS = 15 * 60_000;
const DEFAULT_INTERVAL_MS = 60_000;

export class PreparedCompactionScheduler {
  private readonly inFlight = new Set<string>();
  private readonly lastPreparedAt = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly minIntervalMs: number;
  private readonly trigger: number;

  constructor(private readonly options: PreparedCompactionSchedulerOptions) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_INTERVAL_MS;
    this.trigger = options.trigger ?? 0.7;
  }

  /** True when preparation is worth starting right now. */
  shouldPrepare(accounting: ContextAccounting, now = Date.now()): boolean {
    if (!shouldPrepareCompaction(accounting, this.trigger)) return false;
    const diagnosis = diagnosePressure(accounting);
    if (diagnosis.kind === 'fixed-prefix' || diagnosis.kind === 'window-too-small') {
      return false;
    }
    const key = accounting.sessionId;
    if (this.inFlight.has(key)) return false;
    const last = this.lastPreparedAt.get(key);
    return last === undefined || now - last >= this.minIntervalMs;
  }

  isPreparing(sessionId: string): boolean {
    return this.inFlight.has(sessionId);
  }

  /**
   * Start a preparation. Returns the candidate when it finished, or null when
   * it was skipped. Failures are reported to the caller, never retried here.
   */
  async prepare(input: PrepareCompactionInput): Promise<CompactionCandidate | null> {
    const now = input.now ?? Date.now();
    if (this.inFlight.has(input.sessionId)) return null;
    this.inFlight.add(input.sessionId);
    try {
      const { summary, summaryTokens } = await input.summarize();
      const candidate: CompactionCandidate = {
        id: input.candidateId,
        preparedAt: now,
        state: input.state,
        modelKey: input.modelKey,
        summary,
        summaryTokens,
        coveredThroughEntryId: input.coveredThroughEntryId,
        ...(input.providerId ? { providerId: input.providerId } : {}),
        ...(input.coveredEntryIds ? { coveredEntryIds: input.coveredEntryIds } : {}),
        ...(input.focusInstructions ? { focusInstructions: input.focusInstructions } : {}),
        ...(input.integrity ? { integrity: input.integrity } : {}),
        ...(input.metrics ? { metrics: input.metrics } : {}),
        ...(input.nativeState !== undefined ? { nativeState: input.nativeState } : {}),
        ...(input.archiveIds ? { archiveIds: input.archiveIds } : {}),
      };
      // Do not accumulate stale candidates for the same session/branch; the
      // newest valid candidate replaces them atomically after it is saved.
      const previous = await this.options.store.load(input.sessionId).catch(() => []);
      await this.options.store.save(candidate);
      for (const old of previous) {
        if (
          old.id !== candidate.id &&
          old.state.sessionId === candidate.state.sessionId &&
          old.state.branchId === candidate.state.branchId
        ) {
          await this.options.store.remove(old.id).catch(() => undefined);
        }
      }
      this.lastPreparedAt.set(input.sessionId, now);
      return candidate;
    } finally {
      this.inFlight.delete(input.sessionId);
    }
  }

  /**
   * Return the newest candidate that is valid for the current state. Invalid
   * or expired candidates are removed from the store, not patched.
   */
  async takeValid(
    sessionId: string,
    current: CompactionContextState,
    options: {
      isAncestor?: (ancestorId: string, descendantId: string) => boolean;
      now?: number;
      ttlMs?: number;
      /** Report rejected candidates instead of silently discarding them. */
      onDiscard?: (candidate: CompactionCandidate, reasons: readonly string[]) => void;
    } = {},
  ): Promise<CompactionCandidate | null> {
    const now = options.now ?? Date.now();
    const ttlMs = options.ttlMs ?? this.ttlMs;
    const candidates = [...await this.options.store.load(sessionId)]
      .sort((a, b) => b.preparedAt - a.preparedAt);
    for (const candidate of candidates) {
      if (now - candidate.preparedAt > ttlMs) {
        options.onDiscard?.(candidate, ['candidate expired']);
        await this.options.store.remove(candidate.id).catch(() => undefined);
        continue;
      }
      const validation = validateCandidate(candidate, current, options.isAncestor);
      if (validation.valid) return candidate;
      options.onDiscard?.(candidate, validation.reasons);
      // A candidate that does not match the current context is never patched
      // or replayed; it is removed so a later state cannot accidentally see it.
      await this.options.store.remove(candidate.id).catch(() => undefined);
    }
    return null;
  }

  async discard(candidateId: string): Promise<void> {
    await this.options.store.remove(candidateId);
  }

  async discardForSession(sessionId: string): Promise<number> {
    const candidates = await this.options.store.load(sessionId);
    let removed = 0;
    for (const candidate of candidates) {
      await this.options.store.remove(candidate.id).catch(() => undefined);
      removed += 1;
    }
    return removed;
  }
}
