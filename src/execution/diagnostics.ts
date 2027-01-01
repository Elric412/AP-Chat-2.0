/**
 * Measured execution overhead diagnostics.
 *
 * These records report wall-clock timings observed inside one runtime process
 * and actual provider/tool/resource usage reported by that runtime. They are
 * not synthetic benchmarks, and they make no claim about answer quality or
 * model capability.
 */

export type ExecutionTimingName =
  | 'contractPreparationMs'
  | 'apniAdaptationMs'
  | 'contextCompilationMs'
  | 'memoryRetrievalMs'
  | 'outcomeFinalizationDelayMs';

export interface ExecutionTimingSnapshot {
  readonly contractPreparationMs: number;
  readonly apniAdaptationMs: number;
  readonly contextCompilationMs: number;
  readonly memoryRetrievalMs: number;
  readonly outcomeFinalizationDelayMs: number;
}

export interface ExecutionUsageSnapshot {
  readonly providerId: string | null;
  readonly modelId: string | null;
  readonly tokens: number | null;
  readonly toolsInvoked: readonly string[];
  readonly resources: readonly string[];
}

export interface ExecutionDiagnosticsInput {
  readonly surface: string;
  readonly runId?: string | null;
  readonly usage: ExecutionUsageSnapshot;
  readonly now?: number;
}

export interface ExecutionDiagnosticsReport {
  readonly kind: 'measured-runtime-overhead';
  readonly schemaVersion: 1;
  readonly surface: string;
  readonly runId: string | null;
  readonly capturedAt: number;
  readonly timingsMs: ExecutionTimingSnapshot;
  readonly usage: ExecutionUsageSnapshot;
  readonly simulatedBenchmark: false;
  readonly note: string;
}

const TIMING_KEYS: readonly ExecutionTimingName[] = [
  'contractPreparationMs',
  'apniAdaptationMs',
  'contextCompilationMs',
  'memoryRetrievalMs',
  'outcomeFinalizationDelayMs',
];

const HONEST_NOTE =
  'Measured wall-clock overhead and observed usage from this runtime only. '
  + 'This is not a simulated benchmark and makes no claim about answer quality or model capability.';

function nonNegative(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value * 100) / 100);
}

function uniqueTools(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const name of names) {
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export class ExecutionDiagnosticsCollector {
  private readonly timings: Record<ExecutionTimingName, number> = {
    contractPreparationMs: 0,
    apniAdaptationMs: 0,
    contextCompilationMs: 0,
    memoryRetrievalMs: 0,
    outcomeFinalizationDelayMs: 0,
  };

  constructor(private readonly clock: () => number = Date.now) {}

  /** Replace a timing with a single measured duration. */
  record(name: ExecutionTimingName, durationMs: number): void {
    this.timings[name] = nonNegative(durationMs);
  }

  /** Add a duration to a timing; useful when a surface recalls memory per child. */
  add(name: ExecutionTimingName, durationMs: number): void {
    this.timings[name] = nonNegative(this.timings[name] + nonNegative(durationMs));
  }

  /** Mark the start of an operation for a later stop/add call. */
  start(): number {
    return this.clock();
  }

  /** Measure elapsed time since `startedAt` and record it as the timing value. */
  stop(name: ExecutionTimingName, startedAt: number): number {
    const elapsed = nonNegative(this.clock() - startedAt);
    this.record(name, elapsed);
    return elapsed;
  }

  /** Measure elapsed time since `startedAt` and add it to the timing total. */
  addSince(name: ExecutionTimingName, startedAt: number): number {
    const elapsed = nonNegative(this.clock() - startedAt);
    this.add(name, elapsed);
    return elapsed;
  }

  measureSync<T>(name: ExecutionTimingName, fn: () => T): T {
    const startedAt = this.start();
    try {
      return fn();
    } finally {
      this.stop(name, startedAt);
    }
  }

  async measureAsync<T>(name: ExecutionTimingName, fn: () => Promise<T>): Promise<T> {
    const startedAt = this.start();
    try {
      return await fn();
    } finally {
      this.stop(name, startedAt);
    }
  }

  timingsSnapshot(): ExecutionTimingSnapshot {
    const snapshot = {} as Record<ExecutionTimingName, number>;
    for (const key of TIMING_KEYS) snapshot[key] = nonNegative(this.timings[key]);
    return Object.freeze(snapshot);
  }

  report(input: ExecutionDiagnosticsInput): ExecutionDiagnosticsReport {
    return Object.freeze({
      kind: 'measured-runtime-overhead',
      schemaVersion: 1,
      surface: input.surface,
      runId: input.runId ?? null,
      capturedAt: input.now ?? this.clock(),
      timingsMs: this.timingsSnapshot(),
      usage: Object.freeze({
        providerId: input.usage.providerId,
        modelId: input.usage.modelId,
        tokens: input.usage.tokens === null || !Number.isFinite(input.usage.tokens)
          ? null
          : Math.max(0, Math.round(input.usage.tokens)),
        toolsInvoked: Object.freeze(uniqueTools(input.usage.toolsInvoked)),
        resources: Object.freeze(uniqueTools(input.usage.resources)),
      }),
      simulatedBenchmark: false,
      note: HONEST_NOTE,
    });
  }
}
