/**
 * Long-task control: one object that owns the persistent goal, the agent's
 * heartbeats and the context-usage report.
 *
 * The controller is read at `prepare()` and written at `finish()`, so a long
 * task keeps its objective and its recurring checks across turns without any
 * second agent loop.
 */

import type { IntelligenceStore } from '../types';
import { GoalStore, type ThreadGoal } from './goal';
import { HeartbeatStore, type Heartbeat } from './heartbeat';

export interface ContextSnapshot {
  /** Estimated tokens the current turn will send. */
  tokens: number;
  window: number;
  /** Null when the window is unknown. */
  percent: number | null;
  /** True when a compaction was requested by the agent or the budget. */
  compactionRequested: boolean;
}

export interface LongRunPreparation {
  block: string;
  goal: ThreadGoal | null;
  due: Heartbeat[];
  context: ContextSnapshot | null;
}

export class LongRunController {
  readonly goals: GoalStore;
  readonly heartbeats: HeartbeatStore;
  private compactionRequested = false;

  constructor(
    private readonly store: IntelligenceStore,
    readonly scope: string,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.goals = new GoalStore(store, scope, now);
    this.heartbeats = new HeartbeatStore(store, scope, now);
  }

  requestCompaction(): void {
    this.compactionRequested = true;
  }

  get compactionWasRequested(): boolean {
    return this.compactionRequested;
  }

  async prepare(context?: { tokens: number; window: number } | null): Promise<LongRunPreparation> {
    const [goal, due] = await Promise.all([
      this.goals.get().catch(() => null),
      this.heartbeats.due(this.now()).catch(() => []),
    ]);
    const block = [this.goals.block(goal), this.heartbeats.block(due)]
      .filter((part) => part.trim().length > 0)
      .join('\n\n');
    return {
      block,
      goal,
      due,
      context: context
        ? {
          tokens: Math.max(0, Math.round(context.tokens)),
          window: Math.max(1, Math.round(context.window)),
          percent: context.window > 0 ? Math.min(1.5, context.tokens / context.window) : null,
          compactionRequested: this.compactionRequested,
        }
        : null,
    };
  }

  /** Advance fired heartbeats and charge this turn against the goal. */
  async recordRun(input: {
    tokens: number;
    durationMs: number;
    fired: readonly Heartbeat[];
  }): Promise<ThreadGoal | null> {
    for (const beat of input.fired) {
      await this.heartbeats.markFired(beat.id).catch(() => undefined);
    }
    return this.goals.recordUsage(input.tokens, input.durationMs).catch(() => null);
  }
}
