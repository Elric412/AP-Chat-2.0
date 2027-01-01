/**
 * RLM resource management.
 *
 * Every recursive capability has a hard, inspectable ceiling: depth, tool
 * calls, *model* calls, tokens, wall time, concurrency, intermediate storage
 * and spend. Exceeding one stops that operation and reports which limit fired;
 * it never silently truncates reasoning or keeps spending.
 *
 * The ledger also owns the delegate cache. Caching is keyed by the question
 * plus the exact section set, so an unchanged subproblem is never paid for
 * twice within a run, while a genuinely different question still gets a fresh
 * call.
 */

import type { RlmBudget, RlmPricing, RlmUsage, UsageProvenance } from '../types';
import type { RlmDelegateResult } from '../types';

export class RlmBudgetExceeded extends Error {
  constructor(readonly limit: keyof RlmBudget, message: string) {
    super(message);
    this.name = 'RlmBudgetExceeded';
  }
}

export interface LedgerOptions {
  budget: RlmBudget;
  pricing?: RlmPricing | null;
  now?: () => number;
  /** Cache entries kept per run. */
  cacheSize?: number;
}

export interface RecordUsageOptions {
  /** Where the counts came from. Defaults to provider-reported for compatibility. */
  provenance?: UsageProvenance;
  thinkingTokens?: number;
  cachedTokens?: number;
}

const NO_BUDGET: RlmBudget = {
  maxDepth: 2,
  maxCalls: 16,
  maxModelCalls: 6,
  maxTotalTokens: 60_000,
  maxTimeMs: 90_000,
  maxConcurrentCalls: 3,
  maxStorageChars: 200_000,
  maxCostUsd: 0.5,
};

function validCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/**
 * Never let malformed configuration weaken enforcement: an invalid budget
 * field falls back to its conservative default instead of making every
 * comparison false. Zero still means "no ceiling" only where documented.
 */
function normalizeBudget(budget: Partial<RlmBudget> | null | undefined): RlmBudget {
  const source = budget ?? {};
  const pick = (key: keyof RlmBudget, allowZero: boolean): number => {
    const value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return NO_BUDGET[key];
    if (!allowZero && value === 0) return NO_BUDGET[key];
    return value;
  };
  return {
    maxDepth: Math.floor(pick('maxDepth', true)),
    maxCalls: Math.floor(pick('maxCalls', true)),
    maxModelCalls: Math.floor(pick('maxModelCalls', true)),
    maxTotalTokens: pick('maxTotalTokens', true),
    maxTimeMs: pick('maxTimeMs', true),
    maxConcurrentCalls: Math.max(1, Math.floor(pick('maxConcurrentCalls', false))),
    maxStorageChars: pick('maxStorageChars', true),
    maxCostUsd: pick('maxCostUsd', true),
  };
}

function normalizePricing(pricing: RlmPricing | null | undefined): RlmPricing | null {
  if (!pricing) return null;
  const input = pricing.inputPerMillionTokens;
  const output = pricing.outputPerMillionTokens;
  if (
    typeof input !== 'number' || !Number.isFinite(input) || input < 0
    || typeof output !== 'number' || !Number.isFinite(output) || output < 0
  ) return null;
  return { inputPerMillionTokens: input, outputPerMillionTokens: output };
}

export class RlmResourceLedger {
  private toolCalls = 0;
  private modelCalls = 0;
  private providerInput = 0;
  private providerOutput = 0;
  private providerThinking = 0;
  private providerCached = 0;
  private estimatedInput = 0;
  private estimatedOutput = 0;
  private invalidMeasurements = 0;
  private unavailableMeasurements = 0;
  private costUsd = 0;
  private depthReached = 0;
  private cachedCalls = 0;
  private budgetLimitHit: keyof RlmBudget | null = null;
  private readonly budgetValue: RlmBudget;
  private readonly pricing: RlmPricing | null;
  private readonly pricingInvalid: boolean;
  private readonly startedAt: number;
  private readonly cache = new Map<string, RlmDelegateResult>();
  private readonly cacheLimit: number;
  private readonly now: () => number;

  constructor(private readonly options: LedgerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.startedAt = this.now();
    this.cacheLimit = Math.max(4, options.cacheSize ?? 32);
    this.budgetValue = normalizeBudget(options.budget);
    this.pricing = normalizePricing(options.pricing);
    this.pricingInvalid = Boolean(options.pricing) && this.pricing === null;
  }

  get budget(): RlmBudget {
    return this.budgetValue;
  }

  elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAt);
  }

  checkTime(): void {
    const budget = this.budgetValue;
    if (budget.maxTimeMs > 0 && this.elapsedMs() > budget.maxTimeMs) {
      this.budgetLimitHit = 'maxTimeMs';
      throw new RlmBudgetExceeded('maxTimeMs', `Recursive exploration exceeded its ${budget.maxTimeMs}ms time budget.`);
    }
  }

  /** Reserve one tool-level call (search/open/program/outline). */
  reserveToolCall(): void {
    this.checkTime();
    this.toolCalls += 1;
    if (this.toolCalls > this.budgetValue.maxCalls) {
      this.toolCalls -= 1;
      this.budgetLimitHit = 'maxCalls';
      throw new RlmBudgetExceeded('maxCalls', `Recursive context calls exhausted (${this.budgetValue.maxCalls}).`);
    }
  }

  /** Reserve one model invocation at a given recursion depth. */
  reserveModelCall(depth: number): void {
    this.checkTime();
    const budget = this.budgetValue;
    if (!Number.isFinite(depth) || depth > budget.maxDepth) {
      this.budgetLimitHit = 'maxDepth';
      throw new RlmBudgetExceeded('maxDepth', `Recursion depth ${depth} exceeds the configured maximum of ${budget.maxDepth}.`);
    }
    // Fail closed when a prior usage measurement was invalid: the true spend
    // is unknown, so no further model call may be authorized.
    if (this.invalidMeasurements > 0 && budget.maxTotalTokens > 0) {
      this.budgetLimitHit = 'maxTotalTokens';
      throw new RlmBudgetExceeded('maxTotalTokens', 'A previous usage measurement was invalid; further recursive calls are refused to protect the token budget.');
    }
    this.modelCalls += 1;
    if (this.modelCalls > budget.maxModelCalls) {
      this.modelCalls -= 1;
      this.budgetLimitHit = 'maxModelCalls';
      throw new RlmBudgetExceeded('maxModelCalls', `Recursive model calls exhausted (${budget.maxModelCalls}).`);
    }
    if (budget.maxTotalTokens > 0 && this.totalTokens() > budget.maxTotalTokens) {
      this.modelCalls -= 1;
      this.budgetLimitHit = 'maxTotalTokens';
      throw new RlmBudgetExceeded('maxTotalTokens', `Recursive token budget exhausted (${budget.maxTotalTokens}).`);
    }
    if (budget.maxCostUsd > 0 && this.costUsd >= budget.maxCostUsd) {
      this.modelCalls -= 1;
      this.budgetLimitHit = 'maxCostUsd';
      throw new RlmBudgetExceeded('maxCostUsd', `Recursive spend ceiling reached ($${budget.maxCostUsd}).`);
    }
    this.depthReached = Math.max(this.depthReached, depth);
  }

  recordUsage(inputTokens: number, outputTokens: number, options: RecordUsageOptions = {}): void {
    const provenance: UsageProvenance = options.provenance ?? 'provider_reported';
    if (provenance === 'unavailable') {
      this.unavailableMeasurements += 1;
      return;
    }
    const input = validCount(inputTokens);
    const output = validCount(outputTokens);
    if (input === null || output === null) {
      // Invalid measurements never subtract from recorded usage and never
      // authorize more spending: they are counted and the ledger fails closed.
      this.invalidMeasurements += 1;
      return;
    }
    const thinking = validCount(options.thinkingTokens) ?? 0;
    const cached = validCount(options.cachedTokens) ?? 0;
    if (provenance === 'provider_reported') {
      this.providerInput += input;
      this.providerOutput += output;
      this.providerThinking += thinking;
      // Cached tokens are a subset of input; they are tracked, never added.
      this.providerCached += cached;
    } else {
      this.estimatedInput += input;
      this.estimatedOutput += output;
    }
    if (this.pricing) {
      this.costUsd +=
        (input / 1_000_000) * this.pricing.inputPerMillionTokens
        + (output / 1_000_000) * this.pricing.outputPerMillionTokens;
    }
    if (this.budgetValue.maxTotalTokens > 0 && this.totalTokens() > this.budgetValue.maxTotalTokens) {
      // Stop the *next* reservation; the current call already happened.
      this.modelCalls = this.budgetValue.maxModelCalls;
      this.budgetLimitHit = 'maxTotalTokens';
    }
  }

  recordCached(): void {
    this.cachedCalls += 1;
  }

  private totalTokens(): number {
    return this.providerInput + this.estimatedInput + this.providerOutput + this.estimatedOutput;
  }

  usageProvenance(): UsageProvenance {
    const provider = this.providerInput + this.providerOutput + this.providerThinking + this.providerCached;
    const estimated = this.estimatedInput + this.estimatedOutput;
    if (provider > 0 && estimated > 0) return 'mixed';
    if (provider > 0) return 'provider_reported';
    if (estimated > 0) return 'estimated';
    return 'unavailable';
  }

  usage(storageChars: number): RlmUsage {
    const inputTokens = this.providerInput + this.estimatedInput;
    const outputTokens = this.providerOutput + this.estimatedOutput;
    return {
      inputTokens,
      outputTokens,
      modelCalls: this.modelCalls,
      toolCalls: this.toolCalls,
      depthReached: this.depthReached,
      cachedCalls: this.cachedCalls,
      costUsd: Number(this.costUsd.toFixed(6)),
      elapsedMs: this.elapsedMs(),
      storageChars,
      totalTokens: inputTokens + outputTokens,
      thinkingTokens: this.providerThinking,
      cachedTokens: this.providerCached,
      usageProvenance: this.usageProvenance(),
      providerReported: {
        inputTokens: this.providerInput,
        outputTokens: this.providerOutput,
        thinkingTokens: this.providerThinking,
        cachedTokens: this.providerCached,
        totalTokens: this.providerInput + this.providerOutput,
      },
      estimated: {
        inputTokens: this.estimatedInput,
        outputTokens: this.estimatedOutput,
        thinkingTokens: 0,
        cachedTokens: 0,
        totalTokens: this.estimatedInput + this.estimatedOutput,
      },
      costEstimated: this.pricing !== null || this.pricingInvalid,
      invalidMeasurements: this.invalidMeasurements,
      budgetLimitHit: this.budgetLimitHit,
    };
  }

  /* ── delegate cache ─────────────────────────────────────────────────── */

  cacheGet(key: string): RlmDelegateResult | null {
    return this.cache.get(key) ?? null;
  }

  cachePut(key: string, result: RlmDelegateResult): void {
    this.cache.set(key, result);
    while (this.cache.size > this.cacheLimit) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}

/**
 * Bounded concurrency. Map-style analysis is only fast if independent
 * subcalls actually overlap, and only safe if the number in flight is capped.
 */
export function createLimiter(maxConcurrent: number) {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const queue: Array<() => void> = [];

  const acquire = (): Promise<void> => new Promise((resolve) => {
    if (active < limit) {
      active += 1;
      resolve();
      return;
    }
    queue.push(() => {
      active += 1;
      resolve();
    });
  });

  const release = (): void => {
    active = Math.max(0, active - 1);
    const next = queue.shift();
    if (next) next();
  };

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    await acquire();
    try {
      return await task();
    } finally {
      release();
    }
  };
}

/** Stable, dependency-free hash used for delegate cache keys. */
export function hashKey(parts: readonly string[]): string {
  let hash = 5381;
  for (const part of parts) {
    for (let index = 0; index < part.length; index += 1) {
      hash = ((hash << 5) + hash + part.charCodeAt(index)) | 0;
    }
    hash = ((hash << 5) + hash + 31) | 0;
  }
  return (hash >>> 0).toString(36);
}
