import { beforeEach, describe, expect, it } from 'vitest';
import { parsePlanSteps, renderPlan } from '../types/plan';
import { planStepsFromTask, planFromSteps } from '../lib/agent-plan';
import { useAppStore } from '../store';
import type { AgentTaskStep } from '../agent/task-runtime';

const taskStep = (overrides: Partial<AgentTaskStep> & Pick<AgentTaskStep, 'id' | 'title' | 'status'>): AgentTaskStep => ({
  detail: '',
  origin: 'model',
  startedAt: null,
  finishedAt: null,
  result: null,
  error: null,
  ...overrides,
});

beforeEach(() => {
  useAppStore.getState().setPlan([]);
});

describe('plan schema lifecycle and metadata', () => {
  it('parses waiting, failed, skipped and cancelled states with runtime metadata', () => {
    const parsed = parsePlanSteps([
      { id: 'a', title: 'Inspect', status: 'done', startedAt: 10, finishedAt: 20, result: 'found files', evidenceCount: 2 },
      { id: 'b', title: 'Write patch', status: 'waiting', failureReason: 'approval needed' },
      { id: 'c', title: 'Run tests', status: 'failed', failureReason: 'suite failed', dependsOn: ['b'] },
      { id: 'd', title: 'Optional', status: 'skipped' },
      { id: 'e', title: 'Stopped item', status: 'stopped' },
    ], { singleActive: true });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.steps.map((step) => step.status)).toEqual(['done', 'waiting', 'failed', 'skipped', 'cancelled']);
    expect(parsed.steps[0]).toMatchObject({ startedAt: 10, finishedAt: 20, result: 'found files', evidenceCount: 2 });
    expect(parsed.steps[1]?.failureReason).toBe('approval needed');
    expect(parsed.steps[2]?.failureReason).toBe('suite failed');
    const rendered = renderPlan(parsed.steps);
    expect(rendered).toContain('[?] b: Write patch');
    expect(rendered).toContain('[!] c: Run tests');
    expect(rendered).toContain('[-] d: Optional');
  });

  it('projects actual task state, approval waiting, dependency blocking and failure reasons', () => {
    const steps: AgentTaskStep[] = [
      taskStep({ id: 'a', title: 'Done step', status: 'completed', startedAt: 1, finishedAt: 2, result: 'ok', evidenceCount: 1 }),
      taskStep({ id: 'b', title: 'Failed step', status: 'failed', error: 'command exited 1' }),
      taskStep({ id: 'c', title: 'Depends on failure', status: 'pending', dependsOn: ['b'] }),
      taskStep({ id: 'd', title: 'Running step', status: 'running', startedAt: 5, dependsOn: ['a'] }),
    ];
    const waiting = planStepsFromTask(steps, 'waiting_for_approval');
    expect(waiting.map((step) => step.status)).toEqual(['done', 'blocked', 'blocked', 'waiting']);
    expect(waiting[1]?.failureReason).toBe('command exited 1');
    expect(waiting[2]?.failureReason).toMatch(/Failed step/);
    expect(waiting[0]).toMatchObject({ result: 'ok', evidenceCount: 1, startedAt: 1, finishedAt: 2 });

    const active = planStepsFromTask(steps, 'running');
    expect(active[3]?.status).toBe('active');

    const plan = planFromSteps(waiting, 'running');
    expect(plan.total).toBe(4);
    expect(plan.done).toBe(1);
    expect(plan.failedCount).toBe(2);
  });

  it('refuses a stale plan revision while accepting a newer one and a new plan id', () => {
    const store = useAppStore.getState();
    const newer = parsePlanSteps([
      { id: 'a', title: 'Newer A', status: 'done' },
      { id: 'b', title: 'Newer B', status: 'active' },
    ]);
    const older = parsePlanSteps([
      { id: 'a', title: 'Older A', status: 'pending' },
      { id: 'b', title: 'Older B', status: 'pending' },
    ]);
    if (!newer.ok || !older.ok) throw new Error('fixtures invalid');

    store.setPlan(newer.steps, 'conv-rev', { planId: 'plan-1', revision: 3 });
    store.setPlan(older.steps, 'conv-rev', { planId: 'plan-1', revision: 2 });
    expect(useAppStore.getState().getPlanFor('conv-rev').map((step) => step.title)).toEqual(['Newer A', 'Newer B']);

    store.setPlan(older.steps, 'conv-rev', { planId: 'plan-1', revision: 4 });
    expect(useAppStore.getState().getPlanFor('conv-rev').map((step) => step.title)).toEqual(['Older A', 'Older B']);

    // A different task's plan is not blocked by the previous task's revision math.
    store.setPlan(newer.steps, 'conv-rev', { planId: 'plan-2', revision: 1 });
    expect(useAppStore.getState().getPlanFor('conv-rev').map((step) => step.title)).toEqual(['Newer A', 'Newer B']);
  });
});
