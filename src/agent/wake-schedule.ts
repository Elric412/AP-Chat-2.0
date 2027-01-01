/**
 * Wake scheduling for long-running tool calls.
 *
 * A wake schedule decides when a long-running call next wakes the model: early,
 * then less often, as a person glances. `max_gap_sec` and the prompt cache's
 * deadline cap the gap; a capped wake fires regardless, so a quiet call is still
 * seen and the cache stays warm.
 */

export interface NextWake {
  readonly delaySec: number;
  readonly firesEvenWithoutNewOutput: boolean;
}

export interface WakeScheduleOptions {
  firstGapSec?: number;
  gapGrowth?: number;
  maxGapSec?: number;
}

export class WakeSchedule {
  readonly firstGapSec: number;
  readonly gapGrowth: number;
  readonly maxGapSec: number;

  constructor(options: WakeScheduleOptions = {}) {
    const firstGapSec = options.firstGapSec ?? 15;
    const gapGrowth = options.gapGrowth ?? 1;
    const maxGapSec = options.maxGapSec ?? 300;
    if (!Number.isFinite(firstGapSec) || firstGapSec <= 0) {
      throw new Error(`firstGapSec must be a number of seconds above 0, got ${firstGapSec}.`);
    }
    if (!Number.isFinite(maxGapSec) || maxGapSec <= 0) {
      throw new Error(`maxGapSec must be a number of seconds above 0, got ${maxGapSec}.`);
    }
    if (!Number.isFinite(gapGrowth) || gapGrowth < 0) {
      throw new Error(`gapGrowth must be a number at least 0, got ${gapGrowth}.`);
    }
    this.firstGapSec = firstGapSec;
    this.gapGrowth = gapGrowth;
    this.maxGapSec = maxGapSec;
  }

  delaySecUntilNextWake(
    elapsedSec: number,
    options: { cacheLeftSec: number; callLeftSec?: number } = { cacheLeftSec: Infinity },
  ): NextWake {
    const cacheLeftSec = options.cacheLeftSec ?? Infinity;
    const callLeftSec = options.callLeftSec ?? Infinity;
    const paced = Math.max(this.firstGapSec, this.gapGrowth * elapsedSec);
    const cap = Math.min(cacheLeftSec, this.maxGapSec, callLeftSec);
    const delay = Math.max(0, Math.min(paced, cap));
    return { delaySec: delay, firesEvenWithoutNewOutput: cap <= paced };
  }

  toString(): string {
    return `${this.firstGapSec}s ${this.gapGrowth} ${this.maxGapSec}s`;
  }
}

export interface ToolWakeSchedules {
  default: WakeSchedule | null;
  perTool: Readonly<Record<string, WakeSchedule | null>>;
}

export function createToolWakeSchedules(
  input: { default?: WakeSchedule | null; perTool?: Readonly<Record<string, WakeSchedule | null>> } = {},
): ToolWakeSchedules {
  return {
    default: input.default === undefined ? new WakeSchedule() : input.default,
    perTool: input.perTool ?? {},
  };
}

export function resolveWakeSchedule(
  schedules: ToolWakeSchedules,
  toolName: string,
): WakeSchedule | null {
  if (Object.prototype.hasOwnProperty.call(schedules.perTool, toolName)) {
    return schedules.perTool[toolName] ?? null;
  }
  return schedules.default;
}