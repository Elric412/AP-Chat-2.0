/**
 * Persistent thread goal.
 *
 * A goal is the one piece of state that lets a run outlive a turn: the
 * objective, its budget and its usage survive until the work is actually done.
 * The runtime re-surfaces it every turn, and only an explicit completion call
 * closes it — stopping early is not completion.
 */

import type { IntelligenceStore } from '../types';

export type GoalStatus = 'active' | 'paused' | 'budget_limited' | 'completed' | 'errored';

export const VALID_GOAL_TRANSITIONS: Readonly<Record<GoalStatus, readonly GoalStatus[]>> = {
  active: ['paused', 'budget_limited', 'completed', 'errored'],
  paused: ['active', 'completed', 'errored'],
  budget_limited: ['active', 'paused', 'completed', 'errored'],
  completed: [],
  errored: [],
};

export function canTransitionGoal(from: GoalStatus, to: GoalStatus): boolean {
  if (from === to) return true;
  return VALID_GOAL_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface ThreadGoal {
  id: string;
  scope: string;
  objective: string;
  status: GoalStatus;
  /** Null when no budget was requested; enforcement is then time/context only. */
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedMs: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

const GOAL_LIMITS = {
  objective: 1_200,
  minBudget: 1_000,
  maxBudget: 20_000_000,
} as const;

const OPEN_STATUSES: readonly GoalStatus[] = ['active', 'paused', 'budget_limited'];

export interface GoalCreateResult {
  goal?: ThreadGoal;
  error?: string;
}

export class GoalStore {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly scope: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private id(): string {
    return `goal:${this.scope}`;
  }

  async get(): Promise<ThreadGoal | null> {
    const rows = await this.store.list<ThreadGoal>('goals');
    return rows.find((goal) => goal.scope === this.scope) ?? null;
  }

  async create(objective: string, tokenBudget?: number | null): Promise<GoalCreateResult> {
    const text = objective.trim();
    if (!text) return { error: 'goal objective cannot be empty' };
    const existing = await this.get();
    if (existing && OPEN_STATUSES.includes(existing.status)) {
      return {
        error:
          `a ${existing.status} goal already exists ("${existing.objective.slice(0, 80)}"). `
          + 'Complete it before starting another; goals are not inferred from ordinary tasks.',
      };
    }
    const now = this.now();
    const budget = typeof tokenBudget === 'number' && Number.isFinite(tokenBudget)
      ? Math.min(GOAL_LIMITS.maxBudget, Math.max(GOAL_LIMITS.minBudget, Math.round(tokenBudget)))
      : null;
    const goal: ThreadGoal = {
      id: this.id(),
      scope: this.scope,
      objective: text.slice(0, GOAL_LIMITS.objective),
      status: 'active',
      tokenBudget: budget,
      tokensUsed: 0,
      timeUsedMs: 0,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await this.store.upsert('goals', goal);
    return { goal };
  }

  async complete(): Promise<GoalCreateResult & { report?: string }> {
    const existing = await this.get();
    if (!existing) return { error: 'there is no goal to complete' };
    if (existing.status === 'completed') return { goal: existing, report: 'The goal is already complete.' };
    if (!canTransitionGoal(existing.status, 'completed')) {
      return { error: `cannot complete a goal in status "${existing.status}"` };
    }
    const now = this.now();
    const goal: ThreadGoal = {
      ...existing,
      status: 'completed',
      completedAt: now,
      updatedAt: now,
    };
    await this.store.upsert('goals', goal);
    const report = existing.tokenBudget
      ? `Completed using ${existing.tokensUsed} of ${existing.tokenBudget} tokens.`
      : `Completed using ${existing.tokensUsed} tokens.`;
    return { goal, report };
  }

  /** Record this turn's usage. Crossing the budget pauses the goal honestly. */
  async recordUsage(tokens: number, elapsedMs: number): Promise<ThreadGoal | null> {
    const existing = await this.get();
    if (!existing || existing.status === 'completed') return existing;
    const tokensUsed = existing.tokensUsed + Math.max(0, Math.round(tokens));
    const timeUsedMs = existing.timeUsedMs + Math.max(0, Math.round(elapsedMs));
    const overBudget = existing.tokenBudget !== null && tokensUsed >= existing.tokenBudget;
    const status: GoalStatus = overBudget && existing.status === 'active'
      ? 'budget_limited'
      : existing.status;
    const next: ThreadGoal = {
      ...existing,
      tokensUsed,
      timeUsedMs,
      status,
      updatedAt: this.now(),
    };
    await this.store.upsert('goals', next);
    return next;
  }

  async setPaused(paused: boolean): Promise<ThreadGoal | null> {
    const existing = await this.get();
    if (!existing) return null;
    const target: GoalStatus = paused ? 'paused' : 'active';
    if (!canTransitionGoal(existing.status, target)) return existing;
    const next: ThreadGoal = {
      ...existing,
      status: target,
      updatedAt: this.now(),
    };
    await this.store.upsert('goals', next);
    return next;
  }

  /** What the model sees each turn. Bounded, and never a second transcript. */
  block(goal: ThreadGoal | null): string {
    if (!goal) return '';
    const budget = goal.tokenBudget === null
      ? `${goal.tokensUsed} tokens used, no token budget`
      : `${goal.tokensUsed}/${goal.tokenBudget} tokens used`;
    return [
      '<thread_goal>',
      `Objective: ${goal.objective}`,
      `Status: ${goal.status} · ${budget}`,
      goal.status === 'budget_limited'
        ? 'The token budget is exhausted. Report the current state and what remains instead of starting new work.'
        : 'Continue this objective across turns. Call the goal tool with action "complete" only when the objective is actually achieved and nothing required remains.',
      '</thread_goal>',
    ].join('\n');
  }
}

export function isOpenGoal(goal: ThreadGoal | null): boolean {
  return Boolean(goal && OPEN_STATUSES.includes(goal.status));
}
