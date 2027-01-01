/**
 * Failure prediction.
 *
 * A deterministic, explainable read of an execution trajectory: which
 * observable signals say the run is deteriorating, how strong the evidence is,
 * and what the harness may do about it. It is advisory. Policy, budgets and the
 * kernel state machine still decide, so a predictor bug can waste a suggestion
 * but cannot remove a hard limit or relax verification.
 *
 * The rules are deliberately conservative. One slow step, one failure, or a
 * long legitimate read is not deterioration; a loop is.
 */

import type { JournalEntry } from './types';

export interface StepSignal {
  toolId: string;
  nodeId: string;
  ok: boolean;
  failureClass: string | null;
  /** The step produced or changed an artifact. */
  changedWorkspace: boolean;
  latencyMs: number | null;
  tokens?: number | null;
}

export type RiskBand = 'none' | 'low' | 'moderate' | 'high';

export type Intervention =
  | 'continue'
  | 'gather_context'
  | 'refresh_project_index'
  | 'replan'
  | 'switch_route'
  | 'checkpoint'
  | 'ask_user';

export interface FailureSignal {
  id:
    | 'repeated_action'
    | 'repeated_failure'
    | 'no_progress'
    | 'verification_regression'
    | 'rising_latency'
    | 'context_pressure';
  weight: number;
  detail: string;
}

export interface FailurePrediction {
  risk: RiskBand;
  score: number;
  signals: FailureSignal[];
  intervention: Intervention;
  /** A recommendation for the harness, never an authorization to stop. */
  halt: boolean;
  summary: string;
}

export interface FailurePredictionOptions {
  /** Same tool and node this many times starts to look like a loop. */
  repeatThreshold?: number;
  /** Consecutive steps with no effect before the trajectory counts as stalled. */
  noProgressWindow?: number;
  /** Token count above which context pressure is reported. */
  contextLimit?: number;
}

const DEFAULT_REPEAT = 3;
const DEFAULT_NO_PROGRESS = 4;
const DEFAULT_CONTEXT_LIMIT = 120_000;

function countBy<T>(items: readonly T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const value = key(item);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

function trailingNoProgress(steps: readonly StepSignal[]): number {
  let run = 0;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    const previous = steps[index - 1];
    const repeatsPrevious =
      previous !== undefined && previous.toolId === step.toolId && previous.nodeId === step.nodeId;
    if (step.changedWorkspace || (step.ok && !repeatsPrevious)) break;
    run += 1;
  }
  return run;
}

function risingLatency(steps: readonly StepSignal[]): boolean {
  const latencies = steps
    .slice(-3)
    .map((step) => step.latencyMs)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (latencies.length < 3) return false;
  return latencies[1] >= latencies[0] * 1.5 && latencies[2] >= latencies[1] * 1.5;
}

/**
 * Read a trajectory in order. Signals are additive, and `halt` requires two
 * independent kinds of evidence, so a single threshold cannot stop a run.
 */
export function predictFailure(
  steps: readonly StepSignal[],
  options: FailurePredictionOptions = {},
): FailurePrediction {
  const repeatThreshold = Math.max(2, options.repeatThreshold ?? DEFAULT_REPEAT);
  const noProgressWindow = Math.max(2, options.noProgressWindow ?? DEFAULT_NO_PROGRESS);
  const contextLimit = Math.max(1_000, options.contextLimit ?? DEFAULT_CONTEXT_LIMIT);
  const signals: FailureSignal[] = [];

  const actionCounts = countBy(steps, (step) => `${step.toolId}#${step.nodeId}`);
  const worstRepeat = [...actionCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (worstRepeat && worstRepeat[1] >= repeatThreshold) {
    signals.push({
      id: 'repeated_action',
      weight: 3,
      detail: `${worstRepeat[0].replace('#', ' on ')} ran ${worstRepeat[1]} times in this run`,
    });
  }

  const failureCounts = countBy(
    steps.filter((step) => !step.ok),
    (step) => `${step.toolId}:${step.failureClass ?? 'unknown'}`,
  );
  const worstFailure = [...failureCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (worstFailure && worstFailure[1] >= repeatThreshold) {
    signals.push({
      id: 'repeated_failure',
      weight: 3,
      detail: `${worstFailure[0]} failed ${worstFailure[1]} times`,
    });
  }

  const stalled = trailingNoProgress(steps);
  if (stalled >= noProgressWindow) {
    signals.push({
      id: 'no_progress',
      weight: 2,
      detail: `the last ${stalled} steps changed nothing`,
    });
  }

  const verificationFailures = steps
    .slice(-4)
    .filter((step) => step.failureClass === 'verification_failed').length;
  if (verificationFailures >= 2) {
    signals.push({
      id: 'verification_regression',
      weight: 2,
      detail: `${verificationFailures} recent steps failed verification`,
    });
  }

  if (risingLatency(steps)) {
    signals.push({
      id: 'rising_latency',
      weight: 1,
      detail: 'each of the last three steps took at least 1.5x the previous one',
    });
  }

  const tokens = steps.reduce((sum, step) => sum + (step.tokens ?? 0), 0);
  if (tokens >= contextLimit) {
    signals.push({
      id: 'context_pressure',
      weight: 1,
      detail: `${tokens} tokens in context, above the ${contextLimit} budget`,
    });
  }

  const score = signals.reduce((sum, signal) => sum + signal.weight, 0);
  const risk: RiskBand = score === 0 ? 'none' : score <= 2 ? 'low' : score <= 4 ? 'moderate' : 'high';
  const has = (id: FailureSignal['id']): boolean => signals.some((signal) => signal.id === id);

  let intervention: Intervention = 'continue';
  if (has('repeated_failure')) intervention = 'switch_route';
  else if (has('repeated_action')) intervention = 'replan';
  else if (has('no_progress')) intervention = 'gather_context';
  else if (has('verification_regression')) intervention = 'ask_user';
  else if (has('context_pressure') || has('rising_latency')) intervention = 'checkpoint';

  const halt = risk === 'high' && has('repeated_failure') && (has('repeated_action') || has('no_progress'));

  return {
    risk,
    score,
    signals,
    intervention,
    halt,
    summary:
      signals.length === 0
        ? 'no deterioration signal in this trajectory'
        : `${risk} risk: ${signals.map((signal) => signal.detail).join('; ')}`,
  };
}

/**
 * Turn a run's journal into ordered step signals. Only dispatched attempts are
 * counted, so a prepared attempt that never ran cannot look like progress.
 */
export function stepsFromJournal(entries: readonly JournalEntry[]): StepSignal[] {
  const dispatched = new Map<string, { toolId: string; nodeId: string; at: number }>();
  const steps: StepSignal[] = [];
  for (const entry of entries) {
    const attemptId = typeof entry.payload.attemptId === 'string' ? entry.payload.attemptId : null;
    if (!attemptId) continue;
    if (entry.kind === 'attempt_dispatched') {
      const toolId = typeof entry.payload.toolId === 'string' ? entry.payload.toolId : 'unknown';
      const nodeId = typeof entry.payload.nodeId === 'string' ? entry.payload.nodeId : 'unknown';
      dispatched.set(attemptId, { toolId, nodeId, at: entry.ts });
      continue;
    }
    const source = dispatched.get(attemptId);
    if (!source) continue;
    if (entry.kind === 'attempt_result') {
      const artifacts = Array.isArray(entry.payload.artifacts) ? entry.payload.artifacts : [];
      steps.push({
        toolId: source.toolId,
        nodeId: source.nodeId,
        ok: true,
        failureClass: null,
        changedWorkspace: artifacts.length > 0,
        latencyMs: entry.ts - source.at,
      });
    } else if (entry.kind === 'attempt_aborted') {
      const failure = entry.payload.failure;
      const failureClass =
        failure && typeof failure === 'object' && typeof (failure as { class?: unknown }).class === 'string'
          ? String((failure as { class: string }).class)
          : null;
      steps.push({
        toolId: source.toolId,
        nodeId: source.nodeId,
        ok: false,
        failureClass,
        changedWorkspace: false,
        latencyMs: entry.ts - source.at,
      });
    }
  }
  return steps;
}
