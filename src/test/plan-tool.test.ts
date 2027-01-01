import { beforeEach, describe, expect, it } from 'vitest';
import { executeTool, getToolDefinitions } from '../engine/tool-executor';
import { useAppStore } from '../store';
import { MAX_PLAN_STEPS, parsePlanSteps, renderPlan } from '../types/plan';
import { ServerToolExecutor } from '../server/tools/server-tool-executor';

const call = (steps: unknown) => ({
  id: 'plan-1',
  toolName: 'update_plan',
  arguments: { steps },
  status: 'pending_approval' as const,
});

beforeEach(() => {
  useAppStore.getState().setPlan([]);
});

describe('plan tool', () => {
  it('is offered to Agent turns and withheld from Chat', () => {
    expect(getToolDefinitions({ agentMode: true }).map((t) => t.name)).toContain('update_plan');
    expect(getToolDefinitions({ agentMode: false }).map((t) => t.name)).not.toContain('update_plan');
  });

  it('routes the create_plan name a model invents to the plan tool', async () => {
    const result = await executeTool({
      id: 'plan-alias',
      toolName: 'create_plan',
      arguments: { steps: [{ id: 'inspect', title: 'Inspect', status: 'active' }] },
      status: 'pending_approval' as const,
    }, 'conv-alias');

    expect(result.isError).toBe(false);
    expect(result.output).toContain('Next: inspect');
    expect(useAppStore.getState().getPlanFor('conv-alias').map((step) => step.id)).toEqual(['inspect']);
  });

  it('stores a valid plan and reports progress to the model', async () => {
    const result = await executeTool(call([
      { id: 'inspect', title: 'Inspect the vault wiring', status: 'done' },
      { id: 'fix', title: 'Fix key lookup', status: 'active' },
      { id: 'verify', title: 'Run the search suite', status: 'pending' },
    ]), 'conv-plan');

    expect(result.isError).toBe(false);
    expect(result.output).toContain('1/3 done');
    expect(useAppStore.getState().plan.map((step) => step.id)).toEqual(['inspect', 'fix', 'verify']);
  });

  it('rejects an oversized plan instead of storing it', async () => {
    const tooMany = Array.from({ length: MAX_PLAN_STEPS + 1 }, (_, index) => ({
      id: `s${index}`,
      title: `Step ${index}`,
      status: 'pending',
    }));

    const result = await executeTool(call(tooMany), 'conv-plan');

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/at most 12 steps/i);
    expect(useAppStore.getState().plan).toHaveLength(0);
  });

  it('corrects a plan that claims two active steps instead of rejecting it', async () => {
    const result = await executeTool(call([
      { id: 'a', title: 'First', status: 'active' },
      { id: 'b', title: 'Second', status: 'active' },
    ]), 'conv-two-active');

    // The plan is applied with the first active step kept: a rejection used to
    // leave the panel on the previous plan and cost the model a whole turn.
    expect(result.isError).toBe(false);
    expect(useAppStore.getState().getPlanFor('conv-two-active').map((step) => step.status))
      .toEqual(['active', 'pending']);
    // The correction is reported in the result the model reads the plan from.
    expect(result.output).toContain('kept "a" active');
    expect(result.output).toMatch(/moved "b" back to pending/);
    expect(result.output).toContain('Next: a');
  });

  it('corrects two active steps on a server-owned run the same way', async () => {
    const result = await new ServerToolExecutor().executeTool(call([
      { id: 'first', title: 'First', status: 'active' },
      { id: 'second', title: 'Second', status: 'active' },
    ]), 'conv-plan');

    expect(result.isError).toBe(false);
    expect(result.output).toContain('kept "first" active');
    expect(result.output).toMatch(/moved "second" back to pending/);
  });

  it('serves the same plan contract on a server-owned run', async () => {
    const result = await new ServerToolExecutor().executeTool(call([
      { id: 'inspect', title: 'Inspect the wiring', status: 'done' },
      { id: 'fix', title: 'Fix the lookup', status: 'active' },
    ]), 'conv-plan');

    expect(result.isError).toBe(false);
    expect(result.output).toContain('1/2 done');
    expect(result.output).toContain('Next: fix');
  });

  it('tells the model what to do next, and what is holding it up', () => {
    expect(renderPlan([
      { id: 'a', title: 'Finished', status: 'done' },
      { id: 'b', title: 'In flight', status: 'active' },
    ])).toContain('Next: b — In flight');

    expect(renderPlan([
      { id: 'a', title: 'Finished', status: 'done' },
      { id: 'b', title: 'Stuck', status: 'blocked' },
    ])).toMatch(/Blocked: b/);

    expect(renderPlan([{ id: 'a', title: 'Finished', status: 'done' }])).toMatch(/verify the result/i);
  });

  it('rejects duplicate ids and missing titles', () => {
    expect(parsePlanSteps([{ id: 'a', title: 'One' }, { id: 'a', title: 'Two' }]).ok).toBe(false);
    expect(parsePlanSteps([{ id: 'a', title: '   ' }]).ok).toBe(false);
    expect(parsePlanSteps('not a plan').ok).toBe(false);
  });

  it('accepts a JSON-string steps array and corrects an unusable id', () => {
    const parsed = parsePlanSteps(JSON.stringify([
      { id: 'step one', title: 'Inspect', status: 'active' },
      { id: 'fix', title: 'Fix it', status: 'pending' },
    ]));

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.steps.map((step) => step.id)).toEqual(['inspect', 'fix']);
    expect(parsed.notes.join(' ')).toMatch(/not a valid id/i);
  });

  it('reports a silently shortened title instead of hiding it', () => {
    const parsed = parsePlanSteps([{ id: 'long', title: 'x'.repeat(240), status: 'pending' }]);

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.steps[0]!.title).toHaveLength(200);
    expect(parsed.notes.join(' ')).toMatch(/shortened to 200/i);
  });

  it('defaults an unknown status to pending rather than trusting it', () => {
    const parsed = parsePlanSteps([{ title: 'Do the thing', status: 'finished' }]);

    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.steps[0].status).toBe('pending');
  });

  it('renders every status so the model can see its own state', () => {
    const text = renderPlan([
      { id: 'a', title: 'Done step', status: 'done' },
      { id: 'b', title: 'Active step', status: 'active' },
      { id: 'c', title: 'Blocked step', status: 'blocked' },
      { id: 'd', title: 'Pending step', status: 'pending' },
    ]);

    expect(text).toContain('[x] a: Done step');
    expect(text).toContain('[~] b: Active step');
    expect(text).toContain('[!] c: Blocked step');
    expect(text).toContain('[ ] d: Pending step');
  });
});
