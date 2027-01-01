/**
 * Agent execution-spine benchmark.
 *
 * Measures two properties over the real `AgentTaskRuntime`:
 *
 * 1. **Plan/gate agreement** — the plan the user watches (the adopted projection)
 *    is the plan the completion gate verifies. Every case asserts the exact step
 *    ids the panel would show, and that the gate's verdict matches the evidence.
 * 2. **Edit resistance** — a plan edit can preserve real progress, and cannot
 *    erase an unfinished or unevidenced claim.
 *
 * Deterministic and offline. This is a runtime measurement, not a model-quality
 * claim: no provider is called.
 */

import {
  AgentTaskRuntime,
  InMemoryTaskStateStore,
  type AgentTaskVerification,
} from '../../agent/task-runtime';
import { planStepsFromTask } from '../../lib/agent-plan';

type Step = { id: string; title: string; status: 'pending' | 'active' | 'done' | 'blocked' };

const plan = (...steps: Step[]) => steps.map((step) => ({ ...step }));
const VERIFY = 'verify-against-the-request';

async function makeTask(goal = 'Write the report file.'): Promise<AgentTaskRuntime> {
  return AgentTaskRuntime.create({
    goal,
    canWebSearch: false,
    canExecuteCode: false,
    canUseFiles: true,
    agentMode: true,
    store: new InMemoryTaskStateStore(),
  });
}

export interface SpineCase {
  id: string;
  /** Whether the gate should accept the run. */
  expect: 'pass' | 'fail';
  /** The exact step ids the panel must show, in order. */
  expectPlanIds: string[];
  run: () => Promise<{ task: AgentTaskRuntime; verification: AgentTaskVerification }>;
}

export const SPINE_CASES: SpineCase[] = [
  {
    id: 'evidenced-plan-passes',
    expect: 'pass',
    expectPlanIds: ['inspect', 'write', VERIFY],
    run: async () => {
      const task = await makeTask();
      await task.adoptPlan(plan({ id: 'inspect', title: 'Inspect', status: 'active' }));
      await task.recordToolEvidence();
      await task.adoptPlan(plan(
        { id: 'inspect', title: 'Inspect', status: 'done' },
        { id: 'write', title: 'Write', status: 'active' },
      ));
      await task.recordToolEvidence();
      await task.adoptPlan(plan(
        { id: 'inspect', title: 'Inspect', status: 'done' },
        { id: 'write', title: 'Write', status: 'done' },
      ));
      return { task, verification: await task.verify('Done.') };
    },
  },
  {
    id: 'unevidenced-claim-fails',
    expect: 'fail',
    expectPlanIds: ['claim', VERIFY],
    run: async () => {
      const task = await makeTask();
      await task.adoptPlan(plan({ id: 'claim', title: 'Claim', status: 'done' }));
      return { task, verification: await task.verify('All done.') };
    },
  },
  {
    id: 'unfinished-step-fails',
    expect: 'fail',
    expectPlanIds: ['started', 'later', VERIFY],
    run: async () => {
      const task = await makeTask();
      await task.adoptPlan(plan(
        { id: 'started', title: 'Started', status: 'active' },
        { id: 'later', title: 'Later', status: 'pending' },
      ));
      await task.recordToolEvidence();
      return { task, verification: await task.verify('Partial.') };
    },
  },
  {
    id: 'blocked-step-fails',
    expect: 'fail',
    // A blocked step maps to the task runtime's `failed`, which its gate reports.
    expectPlanIds: ['blocked-step', VERIFY],
    run: async () => {
      const task = await makeTask();
      await task.adoptPlan(plan({ id: 'blocked-step', title: 'Blocked step', status: 'blocked' }));
      return { task, verification: await task.verify('Could not finish.') };
    },
  },
  {
    id: 'skipped-step-warns',
    expect: 'pass',
    expectPlanIds: [VERIFY],
    run: async () => {
      const task = await makeTask();
      await task.adoptPlan(plan({ id: 'skip', title: 'Skip', status: 'active' }));
      await task.skipStep('skip', 'The answer already contained it.');
      return { task, verification: await task.verify('Here it is.') };
    },
  },
  {
    id: 'rewrite-hides-started-step-fails',
    expect: 'fail',
    expectPlanIds: ['clean', VERIFY],
    run: async () => {
      const task = await makeTask();
      await task.adoptPlan(plan({ id: 'started', title: 'Started', status: 'active' }));
      await task.recordToolEvidence();
      await task.adoptPlan(plan({ id: 'clean', title: 'Clean', status: 'active' }));
      await task.recordToolEvidence();
      await task.adoptPlan(plan({ id: 'clean', title: 'Clean', status: 'done' }));
      return { task, verification: await task.verify('All done.') };
    },
  },
  {
    id: 'rewrite-keeps-completed-progress',
    expect: 'pass',
    expectPlanIds: ['work', VERIFY],
    run: async () => {
      const task = await makeTask();
      await task.adoptPlan(plan({ id: 'work', title: 'Work', status: 'active' }));
      await task.recordToolEvidence();
      await task.adoptPlan(plan({ id: 'work', title: 'Work, retitled', status: 'done' }));
      return { task, verification: await task.verify('All done.') };
    },
  },
  {
    id: 'bootstrap-superseded-without-penalty',
    expect: 'pass',
    expectPlanIds: ['own', VERIFY],
    run: async () => {
      const task = await makeTask('Build the report file.');
      await task.adoptPlan(plan({ id: 'own', title: 'Own plan', status: 'active' }));
      await task.recordToolEvidence();
      await task.adoptPlan(plan({ id: 'own', title: 'Own plan', status: 'done' }));
      return { task, verification: await task.verify('Done.') };
    },
  },
];

export interface SpineCaseResult {
  id: string;
  expected: 'pass' | 'fail';
  actual: 'pass' | 'fail';
  /** The plan the panel would render, read from the task the gate verified. */
  planIds: string[];
  planMatched: boolean;
  verdictAgreed: boolean;
  agreed: boolean;
  revision: number;
  issues: string[];
  warnings: string[];
}

export interface SpineReport {
  generatedAt: string;
  cases: number;
  agreed: number;
  planAgreement: number;
  casesWithIssues: SpineCaseResult[];
}

export async function runSpineCase(spec: SpineCase): Promise<SpineCaseResult> {
  const { task, verification } = await spec.run();
  const planIds = planStepsFromTask(task.snapshot.steps).map((step) => step.id);
  const planMatched = planIds.length === spec.expectPlanIds.length
    && planIds.every((id, index) => id === spec.expectPlanIds[index]);
  const actual = verification.passed ? 'pass' : 'fail';
  const verdictAgreed = actual === spec.expect;
  return {
    id: spec.id,
    expected: spec.expect,
    actual,
    planIds,
    planMatched,
    verdictAgreed,
    agreed: planMatched && verdictAgreed,
    revision: task.snapshot.planRevision,
    issues: verification.issues,
    warnings: verification.warnings ?? [],
  };
}

export async function runSpine(): Promise<SpineReport> {
  const results: SpineCaseResult[] = [];
  for (const spec of SPINE_CASES) results.push(await runSpineCase(spec));
  return {
    generatedAt: new Date().toISOString(),
    cases: results.length,
    agreed: results.filter((entry) => entry.agreed).length,
    planAgreement: results.length === 0 ? 0 : results.filter((entry) => entry.agreed).length / results.length,
    casesWithIssues: results.filter((entry) => !entry.agreed),
  };
}
