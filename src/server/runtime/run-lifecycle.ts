/**
 * Run lifecycle: idle, soft and hard budgets.
 *
 * A single wall-clock kill switch treated a productive 11-minute agent run and
 * a wedged stream identically: both were aborted and the run was marked
 * `failed`, losing the partial work. Three clocks fix that:
 *
 *   idle  — no sign of life for N minutes: something is wedged, abort.
 *   soft  — planned budget used: stop exploring and write the best answer.
 *   hard  — soft + grace: wrap-up overran, abort (partial output is saved).
 *
 * The soft deadline is a *signal* passed to executors, never an exception.
 */

import type { DurableRun } from '../types';

export type RunKind = 'chat' | 'agent' | 'research' | 'research-deep' | 'swarm' | 'comparison';

export interface RunBudgetPolicy {
  idleMs: number;
  softMs: number;
  graceMs: number;
}

const MIN = 60_000;

/** Defaults; override with RUN_BUDGET_<KIND>_SOFT_MIN / _GRACE_MIN / _IDLE_MIN. */
export const DEFAULT_RUN_BUDGETS: Record<RunKind, RunBudgetPolicy> = {
  chat: { idleMs: 3 * MIN, softMs: 8 * MIN, graceMs: 2 * MIN },
  agent: { idleMs: 5 * MIN, softMs: 45 * MIN, graceMs: 5 * MIN },
  research: { idleMs: 5 * MIN, softMs: 15 * MIN, graceMs: 4 * MIN },
  'research-deep': { idleMs: 8 * MIN, softMs: 40 * MIN, graceMs: 8 * MIN },
  swarm: { idleMs: 8 * MIN, softMs: 30 * MIN, graceMs: 6 * MIN },
  comparison: { idleMs: 3 * MIN, softMs: 8 * MIN, graceMs: 2 * MIN },
};

function minutesFromEnv(name: string, fallbackMs: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallbackMs;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed * MIN : fallbackMs;
}

export function budgetFor(kind: RunKind): RunBudgetPolicy {
  const base = DEFAULT_RUN_BUDGETS[kind];
  const key = kind.toUpperCase().replace(/-/g, '_');
  return {
    idleMs: minutesFromEnv(`RUN_BUDGET_${key}_IDLE_MIN`, base.idleMs),
    softMs: minutesFromEnv(`RUN_BUDGET_${key}_SOFT_MIN`, base.softMs),
    graceMs: minutesFromEnv(`RUN_BUDGET_${key}_GRACE_MIN`, base.graceMs),
  };
}

export function runKindOf(run: Pick<DurableRun, 'type' | 'config'>): RunKind {
  if (run.type === 'research') {
    return run.config.researchProfile === 'deep' ? 'research-deep' : 'research';
  }
  if (run.type === 'swarm') return 'swarm';
  if (run.type === 'comparison') return 'comparison';
  return run.config.agentMode === true ? 'agent' : 'chat';
}

export type RunBudgetPhase = 'idle' | 'hard';

export class RunBudgetError extends Error {
  readonly code = 'BUDGET_EXCEEDED';
  constructor(readonly phase: RunBudgetPhase, message: string) {
    super(message);
    this.name = 'RunBudgetError';
  }
}

export interface RunLifecycle {
  /** Aborts at the hard deadline or an idle stall. Pass to everything doing I/O. */
  readonly signal: AbortSignal;
  /** Aborts at the soft deadline: stop exploring, finish with what exists. */
  readonly wrapUp: AbortSignal;
  /** Call on every sign of life (event, token, tool result). */
  touch(): void;
  dispose(): void;
}

export function createRunLifecycle(
  policy: RunBudgetPolicy,
  abort: AbortController,
  hooks: { onWrapUp(): void; now?: () => number },
): RunLifecycle {
  const now = hooks.now ?? Date.now;
  const wrap = new AbortController();
  let lastSeen = now();

  const softTimer = setTimeout(() => {
    if (wrap.signal.aborted || abort.signal.aborted) return;
    wrap.abort(new DOMException('Run budget nearly used: wrapping up', 'TimeoutError'));
    hooks.onWrapUp();
  }, policy.softMs);

  const hardMs = policy.softMs + policy.graceMs;
  const hardTimer = setTimeout(() => {
    if (abort.signal.aborted) return;
    abort.abort(new RunBudgetError('hard', `Run used its ${Math.round(hardMs / MIN)} minute budget.`));
  }, hardMs);

  // Idle is sampled rather than reset on a timer per event, so a chatty run
  // cannot keep hundreds of timers alive.
  const idleTimer = setInterval(() => {
    if (abort.signal.aborted) return;
    const quiet = now() - lastSeen;
    if (quiet > policy.idleMs) {
      abort.abort(new RunBudgetError(
        'idle',
        `No progress for ${Math.round(policy.idleMs / MIN)} minute(s).`,
      ));
    }
  }, Math.min(15_000, Math.max(1_000, policy.idleMs / 4)));

  for (const timer of [softTimer, hardTimer, idleTimer]) timer.unref?.();

  return {
    signal: abort.signal,
    wrapUp: wrap.signal,
    touch: () => { lastSeen = now(); },
    dispose: () => {
      clearTimeout(softTimer);
      clearTimeout(hardTimer);
      clearInterval(idleTimer);
    },
  };
}
