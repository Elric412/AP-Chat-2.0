/**
 * Task Control Plane.
 *
 * These tests pin the properties the orchestration engine exists to guarantee:
 * an invalid plan never becomes executable, a task cannot be completed without
 * the evidence its contract names, dependencies are enforced rather than
 * described, a re-plan cannot hide unfinished work, and recovery is bounded
 * instead of retrying the same failing approach forever.
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_EVIDENCE_PER_TASK,
  MAX_REPLANS,
  TaskController,
  canTransitionStage,
  classifyComplexity,
  classifyFailure,
  compilePlan,
  schedule,
  type TaskContract,
} from '../agent/task-control';

const contract = (patch: Partial<TaskContract> & { id: string }): TaskContract => ({
  title: patch.id,
  objective: `Do ${patch.id}`,
  ...patch,
});

const compiled = (tasks: TaskContract[], options: Parameters<typeof compilePlan>[1] = {}) => {
  const plan = compilePlan(tasks, options);
  if (!plan.ok) throw new Error(`plan should compile: ${plan.issues.map((issue) => issue.message).join(' ')}`);
  return plan;
};

const controller = (tasks: TaskContract[], concurrency = 1) => {
  const created = TaskController.create(tasks, { concurrency });
  if (!created.ok) throw new Error(`controller should be created: ${created.error}`);
  return created.controller;
};

describe('task complexity', () => {
  it('answers a one-step request directly, without planning machinery', () => {
    const assessment = classifyComplexity('What does HTTP 429 mean?');
    expect(assessment.level).toBe(0);
    expect(assessment.strategy).toBe('direct');
    expect(assessment.needsPlan).toBe(false);
  });

  it('keeps a few related steps lightweight', () => {
    const assessment = classifyComplexity('Read notes.md and summarise it.');
    expect(assessment.level).toBe(1);
    expect(assessment.needsPlan).toBe(false);
  });

  it('chooses a dependency-checked graph for a multi-deliverable request', () => {
    const assessment = classifyComplexity(
      'Research the latest API changes, then write the migration guide and update the client code, and run the tests.',
    );
    expect(assessment.level).toBeGreaterThanOrEqual(2);
    expect(assessment.needsPlan).toBe(true);
  });

  it('allows parallel work when the request says so', () => {
    const assessment = classifyComplexity(
      'Build the report, the slide deck, the summary and the changelog in parallel.',
    );
    expect(assessment.level).toBe(3);
    expect(assessment.strategy).toBe('parallel');
  });
});

describe('plan compilation', () => {
  it('rejects an empty or oversized plan instead of adopting part of it', () => {
    expect(compilePlan([]).ok).toBe(false);
    expect(compilePlan(Array.from({ length: 13 }, (_, index) => contract({ id: `t${index}` }))).ok).toBe(false);
  });

  it('rejects a plan with a duplicate id', () => {
    const plan = compilePlan([contract({ id: 'a' }), contract({ id: 'a' })]);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.issues[0]!.code).toBe('duplicate-id');
  });

  it('rejects a dependency on a task that is not in the plan', () => {
    const plan = compilePlan([contract({ id: 'a', dependsOn: ['ghost'] })]);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.issues[0]!.code).toBe('unknown-dependency');
  });

  it('rejects a cycle and names it', () => {
    const plan = compilePlan([
      contract({ id: 'a', dependsOn: ['c'] }),
      contract({ id: 'b', dependsOn: ['a'] }),
      contract({ id: 'c', dependsOn: ['b'] }),
    ]);
    expect(plan.ok).toBe(false);
    if (!plan.ok) {
      expect(plan.issues[0]!.code).toBe('cycle');
      expect(plan.issues[0]!.message).toMatch(/a → c → b → a|c → b → a → c/);
    }
  });

  it('drops a self-dependency as a warning rather than failing the plan', () => {
    const plan = compilePlan([contract({ id: 'a', dependsOn: ['a'] })]);
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.issues.map((issue) => issue.code)).toContain('self-dependency');
  });

  it('rejects an unsupported capability and clamps a budget', () => {
    expect(compilePlan([contract({ id: 'a', capabilities: ['telepathy'] as never })]).ok).toBe(false);

    const plan = compilePlan([
      contract({ id: 'a', budget: { maxAttempts: 99, maxToolCalls: 0, timeoutMs: 1 } }),
    ]);
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.tasks[0]!.budget).toMatchObject({ maxAttempts: 5, maxToolCalls: 1, timeoutMs: 1_000 });
      expect(plan.issues.map((issue) => issue.code)).toContain('budget-clamped');
    }
  });

  it('produces a deterministic dependency order that respects priority', () => {
    const plan = compiled([
      contract({ id: 'report', dependsOn: ['research'] }),
      contract({ id: 'research' }),
      contract({ id: 'cleanup', priority: 5 }),
    ]);
    // Priority wins among tasks that are ready: cleanup has no dependencies
    // and the highest priority, so it runs first while report waits.
    expect(plan.order).toEqual(['cleanup', 'research', 'report']);
    expect(plan.tasks.find((task) => task.id === 'report')!.depth).toBe(1);

    // Same input, same plan — the scheduler cannot depend on insertion order
    // alone for its tie-breaks.
    const again = compiled([
      contract({ id: 'report', dependsOn: ['research'] }),
      contract({ id: 'research' }),
      contract({ id: 'cleanup', priority: 5 }),
    ]);
    expect(again.order).toEqual(plan.order);
  });
});

describe('dependency-aware scheduling', () => {
  it('does not schedule a task whose dependency has not succeeded', () => {
    const plan = compiled([
      contract({ id: 'research' }),
      contract({ id: 'write', dependsOn: ['research'] }),
    ]);
    const decision = schedule({
      plan: plan.tasks,
      stages: new Map([['research', 'running'], ['write', 'ready']]),
      concurrency: 2,
    });
    expect(decision.startable).toEqual([]);
    expect(decision.pendingDependencies).toEqual(['write']);
    expect(decision.reasons.write).toMatch(/waits for research/);
  });

  it('runs independent tasks in parallel up to the concurrency limit', () => {
    const plan = compiled([contract({ id: 'a' }), contract({ id: 'b' })]);
    const stages = new Map(plan.order.map((id) => [id, 'ready' as const]));

    const decision = schedule({ plan: plan.tasks, stages, concurrency: 2 });
    expect(decision.startable).toEqual(['a', 'b']);
    expect(decision.next).toBe('a');
    expect(decision.freeSlots).toBe(2);

    const afterStart = schedule({
      plan: plan.tasks,
      stages: new Map([...stages, ['a', 'running' as const]]),
      concurrency: 2,
    });
    expect(afterStart.freeSlots).toBe(1);
    expect(afterStart.startable).toEqual(['b']);
    expect(afterStart.running).toEqual(['a']);

    const saturated = schedule({
      plan: plan.tasks,
      stages: new Map([...stages, ['a', 'running' as const]]),
      concurrency: 1,
    });
    expect(saturated.startable).toEqual([]);
    expect(saturated.next).toBeNull();
  });

  it('blocks a dependent branch but keeps independent tasks running', () => {
    const plan = compiled([
      contract({ id: 'research' }),
      contract({ id: 'write', dependsOn: ['research'] }),
      contract({ id: 'unrelated' }),
    ]);
    const decision = schedule({
      plan: plan.tasks,
      stages: new Map([
        ['research', 'failed'],
        ['write', 'ready'],
        ['unrelated', 'ready'],
      ]),
      concurrency: 2,
    });
    expect(decision.blocked).toEqual(['write']);
    expect(decision.startable).toEqual(['unrelated']);
    expect(decision.reasons.write).toMatch(/did not succeed/);
  });

  it('never starts a task waiting for approval', () => {
    const plan = compiled([contract({ id: 'a' })]);
    const decision = schedule({
      plan: plan.tasks,
      stages: new Map([['a', 'ready']]),
      concurrency: 1,
      awaitingApproval: new Set(['a']),
    });
    expect(decision.startable).toEqual([]);
    expect(decision.reasons.a).toMatch(/waiting for approval/);
  });
});

describe('authoritative task state', () => {
  it('refuses to start a task before its dependency succeeded', () => {
    const run = controller([
      contract({ id: 'research', successCriteria: ['Read the docs'] }),
      contract({ id: 'write', dependsOn: ['research'], successCriteria: ['Write report.md'] }),
    ]);
    expect(run.start('write')).toMatchObject({ ok: false });
    expect(run.start('research')).toEqual({ ok: true });
    expect(run.start('write')).toMatchObject({ ok: false });
    expect(run.complete('research', 'Read the docs.')).toEqual({ ok: true });
    expect(run.start('write')).toEqual({ ok: true });
  });

  it('refuses completion without the evidence its contract names', () => {
    const run = controller([contract({ id: 'write', successCriteria: ['Write report.md'] })]);
    expect(run.start('write')).toEqual({ ok: true });

    const refused = run.complete('write', 'Wrote it.');
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/no tool call behind it/);

    expect(run.recordEvidence({ toolName: 'write_file' })).toBe('write');
    expect(run.complete('write', 'Wrote report.md.')).toEqual({ ok: true });
  });

  it('attributes evidence to the running task and rejects plan bookkeeping', () => {
    const run = controller([
      contract({ id: 'inspect' }),
      contract({ id: 'write', dependsOn: ['inspect'] }),
    ]);
    expect(run.start('inspect')).toEqual({ ok: true });
    expect(run.recordEvidence({ toolName: 'read_file' })).toBe('inspect');
    // `update_plan` is narration, not work, so it is not evidence.
    expect(run.recordEvidence({ toolName: 'update_plan' })).toBeNull();
    expect(run.stateOf('inspect')!.evidence.map((entry) => entry.kind)).toEqual(['read']);
  });

  it('keeps the evidence ledger bounded', () => {
    const run = controller([contract({ id: 'a' })]);
    expect(run.start('a')).toEqual({ ok: true });
    for (let index = 0; index < 100; index += 1) run.recordEvidence({ toolName: 'read_file' });
    expect(run.stateOf('a')!.evidence).toHaveLength(MAX_EVIDENCE_PER_TASK);
  });

  it('rejects a transition its lifecycle does not allow', () => {
    expect(canTransitionStage('succeeded', 'running')).toBe(false);
    expect(canTransitionStage('pending', 'running')).toBe(false);
    const run = controller([contract({ id: 'a' })]);
    expect(run.complete('a', 'Nothing ran.')).toMatchObject({ ok: false });
    expect(run.stateOf('a')!.status).toBe('ready');
  });
});

describe('plan revisions', () => {
  const initial = [
    contract({ id: 'research', successCriteria: ['Read the docs'] }),
    contract({ id: 'write', dependsOn: ['research'], successCriteria: ['Write report.md'] }),
  ];

  it('keeps completed work and its evidence when the same ids are re-sent', () => {
    const run = controller(initial);
    run.start('research');
    run.recordEvidence({ toolName: 'web_search' });
    run.complete('research', 'Read the docs.');
    const before = run.stateOf('research')!;

    const revised = run.revisePlan([
      contract({ id: 'research', title: 'Research (revised)', successCriteria: ['Read the docs'] }),
      contract({ id: 'write', dependsOn: ['research'], successCriteria: ['Write report.md'] }),
    ]);

    expect(revised.ok).toBe(true);
    const after = run.stateOf('research')!;
    expect(after.status).toBe('succeeded');
    expect(after.status).toBe(before.status);
    expect(after.evidence).toHaveLength(1);
  });

  it('records a task dropped while running so the gate fails on it', () => {
    const run = controller(initial);
    run.start('research');
    run.recordEvidence({ toolName: 'web_search' });

    const revised = run.revisePlan([contract({ id: 'write', successCriteria: ['Write report.md'] })]);

    expect(revised.ok).toBe(true);
    expect(revised.retired).toEqual([{ id: 'research', title: 'research', reason: 'unmet' }]);
    const report = run.verify('Here is the report.');
    expect(report.passed).toBe(false);
    expect(report.issues.join(' ')).toMatch(/dropped from the plan while unfinished: "research"/);
  });

  it('leaves the current plan untouched when a revision is invalid', () => {
    const run = controller(initial);
    const revised = run.revisePlan([contract({ id: 'write', dependsOn: ['missing'] })]);

    expect(revised.ok).toBe(false);
    expect(run.order()).toEqual(['research', 'write']);
    expect(run.planRevision).toBe(0);
  });

  it('bounds how often the plan may be revised', () => {
    const run = controller([contract({ id: 'a' })]);
    for (let index = 0; index < MAX_REPLANS; index += 1) {
      expect(run.revisePlan([contract({ id: 'a', title: `Plan ${index}` })]).ok).toBe(true);
    }
    const refused = run.revisePlan([contract({ id: 'a', title: 'One too many' })]);
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/already been revised 3 times/);
  });
});

describe('the completion gate', () => {
  it('fails when a task never completed, and names it', () => {
    const run = controller([
      contract({ id: 'a', successCriteria: ['Read it'] }),
      contract({ id: 'b', dependsOn: ['a'], successCriteria: ['Write it'] }),
    ]);
    run.start('a');
    run.complete('a', 'Read it.');

    const report = run.verify('Done.');
    expect(report.passed).toBe(false);
    expect(report.issues.join(' ')).toMatch(/Task "b" was never completed/);
    expect(report.unfinished).toEqual(['b']);
  });

  it('reports a skipped task as a warning, not as work', () => {
    const run = controller([contract({ id: 'a', successCriteria: ['Write it'] })]);
    run.start('a');
    expect(run.skip('a', 'The answer already contained it')).toEqual({ ok: true });

    const report = run.verify('Here it is.');
    expect(report.passed).toBe(true);
    expect(report.warnings.join(' ')).toMatch(/Task "a" was skipped: The answer already contained it\./);
  });

  it('fails when a task finished before its dependency', () => {
    // Dependency order is part of the gate, not just per-task success. A
    // resumed state is the only way to observe it, which is why the gate reads
    // the timestamps rather than trusting a transition was requested in order.
    const restored = TaskController.restore(
      [contract({ id: 'a' }), contract({ id: 'b', dependsOn: ['a'] })],
      {
        revision: 1,
        tasks: [
          { id: 'a', status: 'succeeded', attempts: 1, startedAt: 10, finishedAt: 100, output: 'Read it.', error: null, evidence: [], revision: 1 },
          { id: 'b', status: 'succeeded', attempts: 1, startedAt: 20, finishedAt: 50, output: 'Wrote it.', error: null, evidence: [], revision: 1 },
        ],
      },
    );
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      const report = restored.controller.verify('Here it is.');
      expect(report.passed).toBe(false);
      expect(report.issues.join(' ')).toMatch(/completed before its dependency/);
    }
  });

  it('passes only when every task is finished with evidence and there is an answer', () => {
    const run = controller([
      contract({ id: 'research', successCriteria: ['Read the docs'] }),
      contract({ id: 'write', dependsOn: ['research'], successCriteria: ['Write report.md'] }),
    ]);
    run.start('research');
    run.recordEvidence({ toolName: 'web_search' });
    expect(run.complete('research', 'Read the docs.')).toEqual({ ok: true });
    run.start('write');
    run.recordEvidence({ toolName: 'write_file' });
    expect(run.complete('write', 'Wrote report.md.')).toEqual({ ok: true });

    expect(run.verify('Here is report.md.')).toMatchObject({ passed: true, issues: [] });
    expect(run.verify('   ').passed).toBe(false);
  });
});

describe('bounded recovery', () => {
  const task = (patch: Partial<TaskContract> = {}) => contract({
    id: 'a',
    successCriteria: ['Write it'],
    budget: { maxAttempts: 2, maxToolCalls: 10, timeoutMs: 10_000 },
    retryPolicy: { maxRetries: 1, allowedStrategies: ['retry', 'alternative', 'remediate'] },
    ...patch,
  });

  it('retries a transient failure only while its budget remains', () => {
    const run = controller([task()]);
    run.start('a');
    const first = run.fail('a', 'The request timed out.');
    expect(first.recovery).toMatchObject({ action: 'retry', strategy: 'retry' });

    expect(run.retry('a')).toEqual({ ok: true });
    expect(run.start('a')).toEqual({ ok: true });
    const second = run.fail('a', 'The request timed out again.');
    expect(second.recovery).toMatchObject({ action: 'alternative' });
  });

  it('does not retry a broken configuration', () => {
    const run = controller([task()]);
    run.start('a');
    const failed = run.fail('a', '401 Unauthorized: invalid API key.');
    expect(classifyFailure('401 Unauthorized: invalid API key.')).toBe('configuration');
    expect(failed.recovery).toMatchObject({ action: 'give_up' });
  });

  it('gives up when the same remediation fails twice', () => {
    const run = controller([task({ budget: { maxAttempts: 5, maxToolCalls: 10, timeoutMs: 10_000 } })]);
    run.start('a');
    const first = run.fail('a', 'The output does not validate.');
    expect(first.recovery).toMatchObject({ action: 'remediate' });
    run.retry('a');
    run.start('a');
    const second = run.fail('a', 'The output does not validate.');
    expect(second.recovery).toMatchObject({ action: 'remediate' });
    run.retry('a');
    run.start('a');
    const third = run.fail('a', 'The output does not validate.');
    expect(third.recovery).toMatchObject({ action: 'give_up' });
  });
});

describe('resume', () => {
  it('resumes a mid-flight task as ready, not as running', () => {
    const run = controller([contract({ id: 'a' }), contract({ id: 'b' })]);
    run.start('a');
    const restored = TaskController.restore(
      [contract({ id: 'a' }), contract({ id: 'b' })],
      run.snapshot(),
    );
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(restored.controller.stateOf('a')!.status).toBe('ready');
      expect(restored.controller.start('a')).toEqual({ ok: true });
    }
  });
});
