/**
 * Loop limits, in one place.
 *
 * They used to be three unrelated literals (server chat 12/32, browser runner
 * 24, swarm 6). Every one of them was low enough that a legitimate long task
 * ran out mid-work, and the forced close read to the user as "I can't do that".
 * The caps are now one table, tunable per deployment, and exhaustion means
 * *wrap up and hand off* (see the runner's closing turn), not fail.
 */

export type LoopMode = 'chat' | 'agent' | 'subagent';

export interface LoopLimits {
  maxIterations: number;
  maxToolCalls: number;
}

/** Positive integer from the environment, ignoring unset/blank/garbage values. */
export function positiveEnvInt(name: string, fallback: number): number {
  const raw = typeof process !== 'undefined' ? process.env?.[name]?.trim() : undefined;
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loopLimitsFor(mode: LoopMode, toolCount: number): LoopLimits {
  // A tool-less turn is a single request; there is nothing to iterate.
  if (toolCount === 0) return { maxIterations: 1, maxToolCalls: 0 };
  switch (mode) {
    case 'agent':
      return {
        maxIterations: positiveEnvInt('AGENT_MAX_ITERATIONS', 60),
        maxToolCalls: positiveEnvInt('AGENT_MAX_TOOL_CALLS', 200),
      };
    case 'subagent':
      return {
        maxIterations: positiveEnvInt('SUBAGENT_MAX_ITERATIONS', 25),
        maxToolCalls: positiveEnvInt('SUBAGENT_MAX_TOOL_CALLS', 60),
      };
    case 'chat':
    default:
      return { maxIterations: 6, maxToolCalls: 24 };
  }
}
