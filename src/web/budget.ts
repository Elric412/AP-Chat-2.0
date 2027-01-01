/**
 * Budget ledger.
 *
 * Caps live in code, so a runaway loop cannot be talked out of them by a page
 * or a model. The ledger is also what the tool envelope reports back, so the
 * model can see how much room is left instead of guessing.
 *
 * Counters are kept separate on purpose: a cached document window is a local
 * read, not a network page fetch, and a batch search of two queries is one
 * tool invocation with two network searches.
 */

import type { BudgetCaps, BudgetKind, BudgetSpent } from './types';

export const DEFAULT_CAPS: BudgetCaps = {
  toolCalls: 24,
  searches: 12,
  opens: 10,
  cachedReads: 40,
  localWork: 160,
  wallMs: 120_000,
  bytes: 8 * 1024 * 1024,
};

/** Tier shape from the plan: quick search through a standard research turn. */
export const TIER_CAPS: Record<1 | 2 | 3 | 4, BudgetCaps> = {
  1: { toolCalls: 3, searches: 2, opens: 1, cachedReads: 6, localWork: 20, wallMs: 12_000, bytes: 2 * 1024 * 1024 },
  2: { toolCalls: 8, searches: 3, opens: 5, cachedReads: 12, localWork: 60, wallMs: 45_000, bytes: 6 * 1024 * 1024 },
  // Normal research used to allow 20 calls / 8 searches / 8 opens / 120 s,
  // which cannot support depth. Both tiers are bounded well below the run's
  // soft deadline so writing and verification still have time.
  3: { toolCalls: 120, searches: 30, opens: 40, cachedReads: 80, localWork: 600, wallMs: 12 * 60_000, bytes: 32 * 1024 * 1024 },
  4: { toolCalls: 500, searches: 100, opens: 150, cachedReads: 200, localWork: 2000, wallMs: 30 * 60_000, bytes: 128 * 1024 * 1024 },
};

export interface ChargeResult {
  ok: boolean;
  reason?: string;
}

export class BudgetLedger {
  readonly caps: BudgetCaps;
  readonly startedAt: number;
  private spent: BudgetSpent = {
    toolCalls: 0,
    searches: 0,
    opens: 0,
    cachedReads: 0,
    localWork: 0,
    wallMs: 0,
    bytes: 0,
  };

  constructor(caps: Partial<BudgetCaps> = {}, startedAt = Date.now()) {
    this.caps = { ...DEFAULT_CAPS, ...caps };
    this.startedAt = startedAt;
  }

  private elapsed(now = Date.now()): number {
    return Math.max(0, now - this.startedAt);
  }

  private check(kind: BudgetKind, amount: number): ChargeResult {
    // Report the resource that is actually exhausted, most specific first.
    if (this.elapsed() >= this.caps.wallMs) {
      return { ok: false, reason: `time budget exhausted (${this.caps.wallMs}ms)` };
    }
    if (kind === 'search' && this.spent.searches + amount > this.caps.searches) {
      return { ok: false, reason: `search budget exhausted (${this.caps.searches})` };
    }
    if (kind === 'open' && this.spent.opens + amount > this.caps.opens) {
      return { ok: false, reason: `page-open budget exhausted (${this.caps.opens})` };
    }
    if (kind === 'cachedRead' && this.spent.cachedReads + amount > this.caps.cachedReads) {
      return { ok: false, reason: `local cache read budget exhausted (${this.caps.cachedReads} window reads)` };
    }
    if ((kind === 'cachedRead' || kind === 'local') && this.spent.localWork + amount > this.caps.localWork) {
      return { ok: false, reason: `local processing budget exhausted (${this.caps.localWork} operations)` };
    }
    if (kind === 'bytes' && this.spent.bytes + amount > this.caps.bytes) {
      return { ok: false, reason: `download budget exhausted (${this.caps.bytes} bytes)` };
    }
    // Local work is not a model-facing tool invocation.
    if (kind !== 'local' && this.spent.toolCalls >= this.caps.toolCalls) {
      return { ok: false, reason: `tool call budget exhausted (${this.caps.toolCalls})` };
    }
    return { ok: true };
  }

  /** Charge before doing the work; a refused charge means the work is skipped. */
  charge(kind: BudgetKind, amount = 1): ChargeResult {
    const verdict = this.check(kind, amount);
    if (!verdict.ok) return verdict;

    if (kind === 'local') {
      this.spent.localWork += amount;
      return { ok: true };
    }
    this.spent.toolCalls += 1;
    if (kind === 'search') this.spent.searches += amount;
    if (kind === 'open') this.spent.opens += amount;
    if (kind === 'bytes') this.spent.bytes += amount;
    if (kind === 'cachedRead') {
      this.spent.cachedReads += amount;
      this.spent.localWork += amount;
    }
    return { ok: true };
  }

  /**
   * Record local extraction or find work after a tool invocation was accepted.
   * Local work never consumes the network page-open or search allowance.
   */
  recordLocalWork(amount = 1): ChargeResult {
    if (!Number.isFinite(amount) || amount <= 0) return { ok: true };
    if (this.elapsed() >= this.caps.wallMs) {
      return { ok: false, reason: `time budget exhausted (${this.caps.wallMs}ms)` };
    }
    if (this.spent.localWork + amount > this.caps.localWork) {
      return { ok: false, reason: `local processing budget exhausted (${this.caps.localWork} operations)` };
    }
    this.spent.localWork += amount;
    return { ok: true };
  }

  /** Account for bytes actually downloaded after the fact. */
  recordBytes(bytes: number): ChargeResult {
    if (!Number.isFinite(bytes) || bytes <= 0) return { ok: true };
    if (this.spent.bytes + bytes > this.caps.bytes) {
      return { ok: false, reason: `download budget exhausted (${this.caps.bytes} bytes)` };
    }
    this.spent.bytes += bytes;
    return { ok: true };
  }

  /** Whether a local cached-window read may proceed, without charging it yet. */
  canReadCached(): ChargeResult {
    return this.check('cachedRead', 1);
  }

  snapshot(): { spent: BudgetSpent; remaining: BudgetSpent; elapsedMs: number } {
    const elapsedMs = this.elapsed();
    return {
      spent: { ...this.spent, wallMs: elapsedMs },
      remaining: {
        toolCalls: Math.max(0, this.caps.toolCalls - this.spent.toolCalls),
        searches: Math.max(0, this.caps.searches - this.spent.searches),
        opens: Math.max(0, this.caps.opens - this.spent.opens),
        cachedReads: Math.max(0, this.caps.cachedReads - this.spent.cachedReads),
        localWork: Math.max(0, this.caps.localWork - this.spent.localWork),
        wallMs: Math.max(0, this.caps.wallMs - elapsedMs),
        bytes: Math.max(0, this.caps.bytes - this.spent.bytes),
      },
      elapsedMs,
    };
  }

  get exhausted(): boolean {
    return this.spent.toolCalls >= this.caps.toolCalls || this.elapsed() >= this.caps.wallMs;
  }
}
