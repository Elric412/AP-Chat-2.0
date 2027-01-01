/**
 * Adaptive execution budget for one agent run.
 *
 * The old caps were flat constants: a task that needed twelve more calls was
 * cut off at the same point whether it was making progress or repeating a
 * failure. This class keeps a *base* allowance from the shared limit table and
 * a hard ceiling, and only moves the working allowance inside that window when
 * the run can show measurable progress (successful calls with new information,
 * or a recovery that worked).
 *
 * Invariants:
 *  - A failing or repetitive run never earns more budget.
 *  - Expansion is bounded by a hard ceiling, an expansion count and — when the
 *    caller states one — a provider limit.
 *  - Everything is deterministic and synchronous; no model call, no timer.
 *  - Nested agents get a share of what their parent has *left*, so nesting
 *    cannot manufacture a fresh allowance.
 */

import { loopLimitsFor, positiveEnvInt, type LoopMode } from './limits';
import type { ExecutionStrategy } from './task-control/complexity';
import type { AntiLoopTelemetry } from './anti-loop';

export interface BudgetLimits {
  maxIterations: number;
  maxToolCalls: number;
}

export interface ExecutionBudgetOptions {
  /** Inferred from what the run was given; defaults to `chat`. */
  mode?: LoopMode;
  /** Caller's configured caps (task controller, mode profile, request). */
  configured?: Partial<BudgetLimits>;
  /** Complexity assessment, so a graph-shaped task starts with more room. */
  strategy?: ExecutionStrategy;
  /** A provider-imposed ceiling this budget may not exceed. */
  providerToolLimit?: number;
  /**
   * When false the budget never expands (a hard user setting). Defaults to
   * true for agent/subagent runs and false for chat.
   */
  expandable?: boolean;
  /** Expansion rounds allowed. Two roughly doubles the base, never more. */
  maxExpansions?: number;
}

export interface BudgetTurn {
  successes: number;
  failures: number;
  /** A call returned information this run had not seen before. */
  newInformation: boolean;
  /** A recovery strategy produced a success. */
  recovered?: boolean;
}

export interface BudgetExpansion {
  at: number;
  from: BudgetLimits;
  to: BudgetLimits;
  reason: string;
}

/** Unified per-run telemetry for budgets, loop interventions and cancellation. */
export interface ExecutionTelemetry {
  budget: ExecutionBudgetTelemetry;
  loop: AntiLoopTelemetry;
  cancellation: {
    requestedAt: number | null;
    completedAt: number | null;
    aborted: boolean;
    latencyMs: number | null;
  };
}

export interface ExecutionBudgetTelemetry {
  base: BudgetLimits;
  hard: BudgetLimits;
  limits: BudgetLimits;
  spent: { iterations: number; toolCalls: number; failedCalls: number; recoveries: number };
  expansions: BudgetExpansion[];
  productiveTurns: number;
  exhaustedBy: 'iterations' | 'tool_calls' | null;
}

/** Ceilings that no adaptive expansion may cross. */
function hardLimitsFor(mode: LoopMode): BudgetLimits {
  switch (mode) {
    case 'agent':
      return {
        maxIterations: positiveEnvInt('AGENT_HARD_MAX_ITERATIONS', 120),
        maxToolCalls: positiveEnvInt('AGENT_HARD_MAX_TOOL_CALLS', 400),
      };
    case 'subagent':
      return {
        maxIterations: positiveEnvInt('SUBAGENT_HARD_MAX_ITERATIONS', 40),
        maxToolCalls: positiveEnvInt('SUBAGENT_HARD_MAX_TOOL_CALLS', 120),
      };
    case 'chat':
    default:
      return { maxIterations: 12, maxToolCalls: 48 };
  }
}

/** How much extra work each complexity strategy justifies up front. */
const STRATEGY_SCALE: Record<ExecutionStrategy, number> = {
  direct: 1,
  sequential: 1.25,
  graph: 1.5,
  parallel: 1.5,
};

export class ExecutionBudget {
  private readonly base: BudgetLimits;
  private readonly hard: BudgetLimits;
  private current: BudgetLimits;
  private readonly expandable: boolean;
  private readonly maxExpansions: number;
  private readonly expansions: BudgetExpansion[] = [];
  private productiveTurns = 0;
  private readonly spent = { iterations: 0, toolCalls: 0, failedCalls: 0, recoveries: 0 };

  constructor(options: ExecutionBudgetOptions = {}) {
    const mode = options.mode ?? 'chat';
    const table = loopLimitsFor(mode, 1);
    const configuredIterations = options.configured?.maxIterations;
    const configuredToolCalls = options.configured?.maxToolCalls;
    const scale = options.strategy ? STRATEGY_SCALE[options.strategy] : 1;
    // The caller's explicit number is respected as given: it usually already
    // reflects the mode profile, and scaling it again would double-count the
    // same decision. Complexity only widens the table default.
    this.base = {
      maxIterations: configuredIterations ?? Math.max(1, Math.ceil(table.maxIterations * scale)),
      maxToolCalls: configuredToolCalls ?? Math.max(0, Math.ceil(table.maxToolCalls * scale)),
    };
    const hard = hardLimitsFor(mode);
    this.hard = {
      maxIterations: Math.max(this.base.maxIterations, hard.maxIterations),
      maxToolCalls: Math.max(this.base.maxToolCalls, hard.maxToolCalls),
    };
    if (options.providerToolLimit !== undefined && options.providerToolLimit > 0) {
      this.hard.maxToolCalls = Math.min(this.hard.maxToolCalls, Math.max(this.base.maxToolCalls, options.providerToolLimit));
    }
    this.current = { ...this.base };
    this.expandable = options.expandable ?? mode !== 'chat';
    this.maxExpansions = Math.max(0, options.maxExpansions ?? 2);
  }

  /** Create a child budget that may only spend what this budget has left. */
  public createChild(mode: LoopMode = 'subagent'): ExecutionBudget {
    const remaining = this.remaining();
    return new ExecutionBudget({
      mode,
      configured: remaining,
      expandable: false,
      maxExpansions: 0,
    });
  }

  /** The allowance in force right now. Re-read it every iteration. */
  public limits(): BudgetLimits {
    return { ...this.current };
  }

  public baseLimits(): BudgetLimits {
    return { ...this.base };
  }

  public hardLimits(): BudgetLimits {
    return { ...this.hard };
  }

  public spendIteration(): void {
    this.spent.iterations += 1;
  }

  public spendToolCall(): void {
    this.spent.toolCalls += 1;
  }

  public spendFailures(count: number): void {
    this.spent.failedCalls += Math.max(0, count);
  }

  public chargeExternal(usage: { iterations?: number; toolCalls?: number; failedCalls?: number }): void {
    this.spent.iterations += Math.max(0, usage.iterations ?? 0);
    this.spent.toolCalls += Math.max(0, usage.toolCalls ?? 0);
    this.spent.failedCalls += Math.max(0, usage.failedCalls ?? 0);
  }

  public remaining(): BudgetLimits {
    return {
      maxIterations: Math.max(0, this.current.maxIterations - this.spent.iterations),
      maxToolCalls: Math.max(0, this.current.maxToolCalls - this.spent.toolCalls),
    };
  }

  public exhaustedBy(): 'iterations' | 'tool_calls' | null {
    if (this.spent.toolCalls >= this.current.maxToolCalls) return 'tool_calls';
    if (this.spent.iterations > this.current.maxIterations) return 'iterations';
    return null;
  }

  /**
   * Feed one completed turn back in. Returns the expansion it granted, if any.
   *
   * Progress is required, not assumed: a run that is failing, or whose calls
   * return the same information, is exactly the run that should not be given
   * more room.
   */
  public observeTurn(turn: BudgetTurn): BudgetExpansion | null {
    if (turn.recovered) this.spent.recoveries += 1;
    const productive = turn.successes > 0 && turn.failures <= turn.successes && turn.newInformation;
    this.productiveTurns = productive ? this.productiveTurns + 1 : 0;
    if (!productive) return null;
    if (!this.expandable) return null;
    if (this.expansions.length >= this.maxExpansions) return null;
    if (this.current.maxIterations >= this.hard.maxIterations && this.current.maxToolCalls >= this.hard.maxToolCalls) {
      return null;
    }
    // Only spend the expansion once the working allowance is genuinely tight;
    // granting it early would just move the interruption later for no reason.
    const iterationUse = this.spent.iterations / Math.max(1, this.current.maxIterations);
    const toolUse = this.spent.toolCalls / Math.max(1, this.current.maxToolCalls);
    const recoveredNeeded = turn.recovered === true && (iterationUse >= 0.4 || toolUse >= 0.4);
    if (!recoveredNeeded && iterationUse < 0.5 && toolUse < 0.5) return null;
    if (this.productiveTurns < 3 && !turn.recovered) return null;

    const from = { ...this.current };
    const next: BudgetLimits = {
      maxIterations: Math.min(
        this.hard.maxIterations,
        Math.max(this.current.maxIterations + 1, Math.ceil(this.current.maxIterations * 1.5)),
      ),
      maxToolCalls: Math.min(
        this.hard.maxToolCalls,
        Math.max(this.current.maxToolCalls + 1, Math.ceil(this.current.maxToolCalls * 1.5)),
      ),
    };
    if (next.maxIterations === from.maxIterations && next.maxToolCalls === from.maxToolCalls) return null;
    this.current = next;
    this.productiveTurns = 0;
    const expansion: BudgetExpansion = {
      at: Date.now(),
      from,
      to: next,
      reason: turn.recovered ? 'recovery succeeded; work continues' : 'measurable progress across three turns',
    };
    this.expansions.push(expansion);
    return expansion;
  }

  public telemetry(): ExecutionBudgetTelemetry {
    return {
      base: this.baseLimits(),
      hard: this.hardLimits(),
      limits: this.limits(),
      spent: { ...this.spent },
      expansions: [...this.expansions],
      productiveTurns: this.productiveTurns,
      exhaustedBy: this.exhaustedBy(),
    };
  }
}
