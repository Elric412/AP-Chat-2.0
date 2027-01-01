/**
 * Task Control Plane benchmark entry point.
 *
 * Run with `npm run bench:task-control`. Prints the legacy and control arms
 * over the same scripted scenarios, so the difference is a measurement rather
 * than a claim.
 */

import {
  TASK_CONTROL_SCENARIOS,
  benchmarkComplexity,
  runTaskControlBenchmark,
} from '../src/bench/task-control/harness';

const report = runTaskControlBenchmark(TASK_CONTROL_SCENARIOS);
const percent = (value: number, total: number) => (total === 0 ? 'n/a' : `${Math.round((value / total) * 100)}%`);

console.log('Task Control Plane benchmark');
console.log(`Scenarios: ${report.scenarios}`);
console.log('');
console.log('Arm      Correct   False success   Invalid plans   Dependency violations');
console.log(
  `legacy   ${percent(report.legacy.correct, report.scenarios).padEnd(9)} ${String(report.legacy.falseSuccess).padEnd(15)} ${String(report.legacy.invalidPlans).padEnd(15)} ${report.legacy.dependencyViolations}`,
);
console.log(
  `control  ${percent(report.control.correct, report.scenarios).padEnd(9)} ${String(report.control.falseSuccess).padEnd(15)} ${String(report.control.invalidPlans).padEnd(15)} ${report.control.dependencyViolations}`,
);
console.log('');
console.log('Per scenario');
for (const row of report.rows) {
  console.log(
    `- ${row.id}: legacy=${row.legacy.passed ? 'pass' : 'fail'}${row.legacy.correct ? '' : ' (wrong)'} `
    + `control=${row.control.passed ? 'pass' : 'fail'}${row.control.correct ? '' : ' (wrong)'} `
    + `evidence=${row.control.evidenceBehindClaims} unfinished_caught=${row.control.unfinishedStepsCaught}`,
  );
}
console.log('');
console.log('Complexity classification');
if (report.control.falseSuccess > 0 || report.control.correct < report.legacy.correct) {
  console.error('FAILED: the control plane reported a false success or did worse than the legacy plan.');
  process.exitCode = 1;
}

for (const row of benchmarkComplexity([
  'What does HTTP 429 mean?',
  'Read notes.md and summarise it.',
  'Research the latest release notes, then write the brief and update the changelog.',
  'Build the report, the slides, the summary and the changelog in parallel.',
])) {
  console.log(`- level ${row.level} (${row.strategy}): ${row.goal}`);
}
