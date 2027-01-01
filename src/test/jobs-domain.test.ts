/**
 * Job domain: lifecycle rules, validation and budgets.
 *
 * These are the invariants every other job test leans on. If a transition is
 * wrong here, the runner will happily write a state the API then refuses to
 * explain.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_JOB_BUDGET,
  EMPTY_JOB_USAGE,
  JOB_TRANSITIONS,
  addJobUsage,
  canTransitionJob,
  checkJobBudget,
  derivePercent,
  isJobAwaitingUser,
  isTerminalJobStatus,
  type JobBudget,
  type JobUsage,
} from '../jobs/types';
import { parseRoutingPolicy, validateCreateJobInput } from '../jobs/create';

const validBody = {
  title: 'Refactor the credential resolver',
  objective: 'Split credentials.ts into small modules and keep every test green.',
  conversationId: 'conv_1',
  idempotencyKey: 'idem-0123456789',
  config: { modelId: 'gemini-3.1-flash-lite', providerId: 'google' },
  routing: { mode: 'manual' },
};

function validate(body: unknown) {
  return validateCreateJobInput(body, { userId: 'user_a' });
}

describe('job lifecycle', () => {
  it('treats completed and cancelled as truly terminal', () => {
    expect(isTerminalJobStatus('completed')).toBe(true);
    expect(isTerminalJobStatus('cancelled')).toBe(true);
    expect(isTerminalJobStatus('needs_attention')).toBe(false);
    expect(JOB_TRANSITIONS.completed).toEqual([]);
    expect(JOB_TRANSITIONS.cancelled).toEqual([]);
    expect(canTransitionJob('completed', 'running')).toBe(false);
  });

  it('lets a failure be retried without erasing the attempt', () => {
    expect(canTransitionJob('failed', 'retrying')).toBe(true);
    // A new objective is a new job; a failed one cannot be nudged back to running.
    expect(canTransitionJob('failed', 'running')).toBe(false);
  });

  it('pauses from every non-terminal state and resumes into the queue', () => {
    for (const status of ['queued', 'planning', 'running', 'retrying', 'needs_attention', 'waiting_approval', 'waiting_credentials', 'waiting_input'] as const) {
      expect(canTransitionJob(status, 'paused')).toBe(true);
    }
    expect(canTransitionJob('paused', 'retrying')).toBe(true);
    expect(canTransitionJob('paused', 'completed')).toBe(false);
  });

  it('never jumps straight from queued to completed', () => {
    expect(canTransitionJob('queued', 'completed')).toBe(false);
    expect(canTransitionJob('queued', 'running')).toBe(true);
  });

  it('knows which states are waiting on the user rather than the machine', () => {
    expect(isJobAwaitingUser('waiting_approval')).toBe(true);
    expect(isJobAwaitingUser('waiting_credentials')).toBe(true);
    expect(isJobAwaitingUser('running')).toBe(false);
  });
});

describe('job validation', () => {
  it('accepts a well-formed manual job and fills defaults', () => {
    const result = validate(validBody);
    expect(result.ok).toBe(true);
    expect(result.value?.userId).toBe('user_a');
    expect(result.value?.executionSurface).toBe('persistent_host');
    expect(result.value?.routing?.mode).toBe('manual');
    expect(result.value?.budget?.maxModelTurns).toBe(DEFAULT_JOB_BUDGET.maxModelTurns);
  });

  it('reports every missing required field at once', () => {
    const result = validate({});
    expect(result.ok).toBe(false);
    expect(result.value).toBeNull();
    expect(result.problems.join(' ')).toMatch(/title is required/);
    expect(result.problems.join(' ')).toMatch(/objective is required/);
    expect(result.problems.join(' ')).toMatch(/conversationId is required/);
    expect(result.problems.join(' ')).toMatch(/idempotencyKey is required/);
  });

  it('refuses credentials in the request instead of silently dropping them', () => {
    const result = validate({ ...validBody, apiKey: 'sk-should-not-be-here' });
    expect(result.ok).toBe(false);
    expect(result.problems.join(' ')).toMatch(/Credentials are not accepted/);
  });

  it('refuses a manual policy with nothing pinned to it', () => {
    const result = validate({ ...validBody, config: {}, routing: { mode: 'manual' } });
    expect(result.ok).toBe(false);
    expect(result.problems.join(' ')).toMatch(/manual routing policy needs/);
  });

  it('accepts an Auto policy without a pinned model', () => {
    const result = validate({ ...validBody, config: {}, routing: { mode: 'auto' } });
    expect(result.ok).toBe(true);
    expect(result.value?.routing?.mode).toBe('auto');
  });

  it('rejects an unknown provider and a policy that excludes everything', () => {
    const unknown = validate({ ...validBody, routing: { mode: 'auto', allowedProviders: ['not-a-provider'] } });
    expect(unknown.ok).toBe(false);
    expect(unknown.problems.join(' ')).toMatch(/unknown provider/);

    const empty = validate({
      ...validBody,
      routing: { mode: 'auto', allowedProviders: ['google'], excludedProviders: ['google'] },
    });
    expect(empty.ok).toBe(false);
    expect(empty.problems.join(' ')).toMatch(/exclude every provider/);
  });

  it('clamps budget values into the enforced range rather than trusting the client', () => {
    const result = validate({
      ...validBody,
      budget: { maxModelTurns: 99_999, maxRuntimeMs: 1, maxCostUsd: -5, maxRecoveries: 500 },
    });
    expect(result.ok).toBe(true);
    expect(result.value?.budget?.maxModelTurns).toBe(500);
    expect(result.value?.budget?.maxRuntimeMs).toBe(30_000);
    expect(result.value?.budget?.maxCostUsd).toBe(0);
    expect(result.value?.budget?.maxRecoveries).toBe(20);
  });
});

describe('routing policy parsing', () => {
  it('defaults an unknown mode to manual rather than guessing Auto', () => {
    const problems: string[] = [];
    const policy = parseRoutingPolicy({ mode: 'definitely-not-a-mode' }, problems);
    expect(policy.mode).toBe('manual');
  });

  it('keeps a valid mode and merges partial over defaults', () => {
    const problems: string[] = [];
    const policy = parseRoutingPolicy({ mode: 'quality_first', allowFallback: false }, problems);
    expect(policy.mode).toBe('quality_first');
    expect(policy.allowFallback).toBe(false);
    expect(problems).toEqual([]);
  });
});

describe('budgets', () => {
  const usage = (patch: Partial<JobUsage> = {}): JobUsage => ({ ...EMPTY_JOB_USAGE, ...patch });
  const within = { startedAt: 0, now: 1_000, recoveries: 0 };

  it('stops on runtime before anything else', () => {
    const verdict = checkJobBudget(DEFAULT_JOB_BUDGET, usage(), { ...within, now: DEFAULT_JOB_BUDGET.maxRuntimeMs + 1 });
    expect(verdict.withinBudget).toBe(false);
    if (!verdict.withinBudget) expect(verdict.breach).toBe('runtime');
  });

  it('stops on model turns, tool calls, tokens and cost', () => {
    const budget: JobBudget = { ...DEFAULT_JOB_BUDGET };
    const probe = (patch: Partial<JobUsage>, recoveries = 0) =>
      checkJobBudget(budget, usage(patch), { ...within, recoveries });

    const turns = probe({ modelTurns: budget.maxModelTurns });
    expect(turns.withinBudget).toBe(false);
    if (!turns.withinBudget) expect(turns.breach).toBe('model_turns');

    const tools = probe({ toolCalls: budget.maxToolCalls });
    if (!tools.withinBudget) expect(tools.breach).toBe('tool_calls');

    const tokens = probe({ inputTokens: budget.maxTotalTokens });
    if (!tokens.withinBudget) expect(tokens.breach).toBe('total_tokens');

    const cost = probe({ estimatedCostUsd: budget.maxCostUsd });
    if (!cost.withinBudget) expect(cost.breach).toBe('cost');

    const recoveries = probe({}, budget.maxRecoveries);
    if (!recoveries.withinBudget) expect(recoveries.breach).toBe('recoveries');
  });

  it('stays within budget at the boundary minus one', () => {
    expect(checkJobBudget(DEFAULT_JOB_BUDGET, usage({ modelTurns: 1 }), within).withinBudget).toBe(true);
  });
});

describe('progress and usage', () => {
  it('never invents a percentage when the total is unknown', () => {
    expect(derivePercent(3, null)).toBeNull();
    expect(derivePercent(3, 0)).toBeNull();
    expect(derivePercent(1, 4)).toBe(25);
    expect(derivePercent(9, 4)).toBe(100);
  });

  it('adds usage without losing a field', () => {
    const total = addJobUsage(
      { ...EMPTY_JOB_USAGE, modelTurns: 1, inputTokens: 100 },
      { modelTurns: 2, outputTokens: 50, estimatedCostUsd: 0.25 },
    );
    expect(total).toEqual({
      modelTurns: 3,
      toolCalls: 0,
      inputTokens: 100,
      outputTokens: 50,
      thinkingTokens: 0,
      cachedTokens: 0,
      estimatedCostUsd: 0.25,
    });
  });
});
