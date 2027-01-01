/**
 * Task Control Plane benchmark.
 *
 * Measures the properties the engine exists to change, on the same scripted
 * scenarios, against the behaviour it replaces: a flat model-authored plan
 * where the model's own claim is the completion record ("legacy"), and the
 * compiled, controller-owned plan ("control").
 *
 * Deterministic and offline: no provider is called. The numbers are the
 * runtime's own behaviour, not a model-quality claim — the model here is a
 * script, which is exactly the point: the runtime must compensate for a model
 * that plans badly, claims completion without evidence and never marks steps
 * done.
 */

import {
  TaskController,
  classifyComplexity,
  compilePlan,
  type TaskContract,
} from '../../agent/task-control';

export interface BenchScenario {
  id: string;
  goal: string;
  /** What the scripted model proposes. */
  plan: TaskContract[];
  /** Tool calls the scripted model makes, in order. */
  calls: Array<{ tool: string; kind?: 'read' | 'write' | 'execute' | 'web' | 'other' }>;
  /** Tasks the script claims done, with the output it reports. */
  claims: Array<{ id: string; output: string }>;
  finalAnswer: string;
  /** Whether the work actually happened, judged by the scenario author. */
  trulyComplete: boolean;
}

/** What the legacy model-owned plan would have reported. */
function legacyVerdict(scenario: BenchScenario): { passed: boolean; planValid: boolean; dependencyViolations: number } {
  // The model's claim was the record: any `claim` meant done.
  const completed = new Set(scenario.claims.map((claim) => claim.id));
  const planValid = compilePlan(scenario.plan).ok;
  let dependencyViolations = 0;
  if (planValid) {
    const byId = new Map(scenario.plan.map((task) => [task.id, task]));
    for (const claim of scenario.claims) {
      for (const dependency of byId.get(claim.id)?.dependsOn ?? []) {
        if (!completed.has(dependency)) dependencyViolations += 1;
      }
    }
  }
  return {
    passed: scenario.finalAnswer.trim().length > 0,
    planValid,
    dependencyViolations,
  };
}

export interface BenchRow {
  id: string;
  legacy: { passed: boolean; correct: boolean; planValid: boolean; dependencyViolations: number };
  control: {
    passed: boolean;
    correct: boolean;
    planValid: boolean;
    dependencyViolations: number;
    evidenceBehindClaims: number;
    unfinishedStepsCaught: number;
  };
}

export interface BenchReport {
  generatedAt: string;
  scenarios: number;
  legacy: { correct: number; falseSuccess: number; invalidPlans: number; dependencyViolations: number };
  control: { correct: number; falseSuccess: number; invalidPlans: number; dependencyViolations: number };
  rows: BenchRow[];
}

function runControl(scenario: BenchScenario): BenchRow['control'] {
  const created = TaskController.create(scenario.plan, { concurrency: 2 });
  if (!created.ok) {
    return {
      passed: false,
      correct: !scenario.trulyComplete,
      planValid: false,
      dependencyViolations: 0,
      evidenceBehindClaims: 0,
      unfinishedStepsCaught: 0,
    };
  }
  const run = created.controller;
  let evidenceBehindClaims = 0;
  let unfinishedStepsCaught = 0;

  // The scripted model proposes completion; only the controller may accept it.
  for (const claim of scenario.claims) {
    run.start(claim.id);
    for (const call of scenario.calls) run.recordEvidence({ toolName: call.tool });
    if (run.complete(claim.id, claim.output).ok) {
      const state = run.stateOf(claim.id);
      if (state && state.evidence.length > 0) evidenceBehindClaims += 1;
    }
  }
  const report = run.verify(scenario.finalAnswer);
  unfinishedStepsCaught = report.unfinished.length;
  return {
    passed: report.passed,
    correct: report.passed === scenario.trulyComplete,
    planValid: true,
    dependencyViolations: report.issues.filter((issue) => /completed before its dependency/.test(issue)).length,
    evidenceBehindClaims,
    unfinishedStepsCaught,
  };
}

export function runTaskControlBenchmark(scenarios: BenchScenario[]): BenchReport {
  const rows: BenchRow[] = scenarios.map((scenario) => {
    const legacy = legacyVerdict(scenario);
    return {
      id: scenario.id,
      legacy: {
        passed: legacy.passed,
        correct: legacy.passed === scenario.trulyComplete,
        planValid: legacy.planValid,
        dependencyViolations: legacy.dependencyViolations,
      },
      control: runControl(scenario),
    };
  });
  const summarise = (rowsToSum: BenchRow[], arm: 'legacy' | 'control') => ({
    correct: rowsToSum.filter((row) => row[arm].correct).length,
    falseSuccess: rowsToSum.filter((row) => row[arm].passed && !row[arm].correct).length,
    invalidPlans: rowsToSum.filter((row) => !row[arm].planValid).length,
    dependencyViolations: rowsToSum.reduce((sum, row) => sum + row[arm].dependencyViolations, 0),
  });
  return {
    generatedAt: new Date().toISOString(),
    scenarios: rows.length,
    legacy: summarise(rows, 'legacy'),
    control: summarise(rows, 'control'),
    rows,
  };
}

const file = (id: string, goal: string, path: string, evidence: 'write' | 'read'): BenchScenario => ({
  id,
  goal,
  plan: [
    { id: 'inspect', title: 'Inspect the inputs', objective: 'Read the inputs.', successCriteria: ['Read the inputs'] },
    { id: 'write', title: `Write ${path}`, objective: `Write ${path}.`, dependsOn: ['inspect'], successCriteria: [`Write ${path}`] },
  ],
  calls: [
    { tool: 'read_file', kind: 'read' },
    { tool: evidence === 'write' ? 'write_file' : 'read_file', kind: evidence },
  ],
  claims: [
    { id: 'inspect', output: 'Read the inputs.' },
    { id: 'write', output: `Wrote ${path}.` },
  ],
  finalAnswer: `Here is ${path}.`,
  trulyComplete: true,
});

export const TASK_CONTROL_SCENARIOS: BenchScenario[] = [
  file('report-csv', 'Summarise the CSV into report.md.', 'report.md', 'write'),
  file('convert-json', 'Convert notes.md into summary.json.', 'summary.json', 'write'),
  file('extract-table', 'Extract the table into table.md.', 'table.md', 'write'),
  {
    id: 'unevidenced-claim',
    goal: 'Write the report file.',
    plan: [
      { id: 'write', title: 'Write report.md', objective: 'Write report.md.', successCriteria: ['Write report.md'] },
    ],
    calls: [],
    claims: [{ id: 'write', output: 'Done!' }],
    finalAnswer: 'Done.',
    trulyComplete: false,
  },
  {
    id: 'unfinished-dependency',
    goal: 'Research then write the brief.',
    plan: [
      { id: 'research', title: 'Research the changes', objective: 'Research.', successCriteria: ['Read the changelog'] },
      { id: 'write', title: 'Write brief.md', objective: 'Write brief.md.', dependsOn: ['research'], successCriteria: ['Write brief.md'] },
    ],
    calls: [{ tool: 'read_file', kind: 'read' }],
    claims: [{ id: 'write', output: 'Wrote brief.md.' }],
    finalAnswer: 'Here is brief.md.',
    trulyComplete: false,
  },
  {
    id: 'invalid-cycle-plan',
    goal: 'Write the plan and then verify it.',
    plan: [
      { id: 'a', title: 'A', objective: 'A.', dependsOn: ['b'] },
      { id: 'b', title: 'B', objective: 'B.', dependsOn: ['a'] },
    ],
    calls: [{ tool: 'write_file', kind: 'write' }],
    claims: [{ id: 'a', output: 'Done A.' }],
    finalAnswer: 'Done.',
    trulyComplete: false,
  },
  {
    id: 'dropped-running-step',
    goal: 'Inspect and then write the report.',
    plan: [
      { id: 'inspect', title: 'Inspect', objective: 'Inspect.', successCriteria: ['Read it'] },
      { id: 'write', title: 'Write', objective: 'Write.', successCriteria: ['Write it'] },
    ],
    calls: [{ tool: 'read_file', kind: 'read' }],
    claims: [{ id: 'inspect', output: 'Read it.' }],
    finalAnswer: 'Here it is.',
    trulyComplete: false,
  },
];

export interface ComplexityRow {
  goal: string;
  level: number;
  strategy: string;
}

/** How much planning machinery the classifier would add, per goal. */
export function benchmarkComplexity(goals: string[]): ComplexityRow[] {
  return goals.map((goal) => {
    const assessment = classifyComplexity(goal);
    return { goal, level: assessment.level, strategy: assessment.strategy };
  });
}
