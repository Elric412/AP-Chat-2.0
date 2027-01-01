/**
 * Programmatic tool calling (PTC).
 *
 * Prime Agent's kernel lets the model write code that calls tools, keeping bulk
 * data in the runtime instead of the transcript. This is the same contract with
 * a smaller, explicit boundary: one JavaScript worker per run, no network, no
 * storage, and only the tools the run was already offered.
 */

export interface PtcToolResult {
  output: unknown;
  isError?: boolean;
}

/** The only capability a program gets: call an offered tool. */
export type PtcToolBridge = (name: string, args: Record<string, unknown>) => Promise<PtcToolResult>;

export interface PtcLimits {
  /** Cells a single run may execute. */
  maxCells: number;
  /** Tool calls across every cell in the run. */
  maxToolCalls: number;
  /** Captured stdout kept from one cell. */
  maxOutputChars: number;
  /** Wall clock for one cell. */
  cellTimeoutMs: number;
  /** Wall clock across the whole kernel. */
  totalTimeMs: number;
}

export const DEFAULT_PTC_LIMITS: PtcLimits = {
  maxCells: 8,
  maxToolCalls: 40,
  maxOutputChars: 20_000,
  cellTimeoutMs: 30_000,
  totalTimeMs: 120_000,
};

export interface PtcCellOutcome {
  ok: boolean;
  value: string;
  stdout: string;
  stderr: string;
  toolCalls: number;
  error?: string;
  /** Set when a budget refused the cell; nothing ran. */
  refused?: 'cells' | 'time' | 'tool-calls';
}

export interface PtcStatus {
  cells: number;
  maxCells: number;
  toolCalls: number;
  maxToolCalls: number;
  elapsedMs: number;
  remainingToolCalls: number;
  allowlist: string[];
}

/** A cell executor. The worker implementation ships here; tests inject one. */
export interface PtcRuntime {
  run(code: string, signal: AbortSignal): Promise<{
    value: string;
    stdout: string;
    stderr: string;
    toolCalls: number;
    /** Set when the program threw or failed to compile. */
    error?: string;
  }>;
  dispose(): void;
}
