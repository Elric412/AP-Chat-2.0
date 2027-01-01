/**
 * Execution-spine benchmark — plan/gate agreement, measured.
 *
 * Run:  npm run bench:spine
 * Save: npm run bench:spine -- --save bench/agent-spine.json
 * Diff: npm run bench:spine -- --compare bench/agent-spine.json
 *
 * Every case runs the real `AgentTaskRuntime`, then asserts:
 *  - the exact plan the panel would render (ids, in order), and
 *  - that the completion gate's verdict matches the evidence.
 *
 * A case fails if either half disagrees. This is what makes "the checklist the
 * user watches is the checklist that gates completion" a checked claim rather
 * than an intention.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runSpine, type SpineReport } from '../src/bench/agent-baseline/spine';

function flag(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  return process.argv[index + 1] ?? null;
}

function reportText(report: SpineReport): string {
  return [
    '',
    '=== Execution spine (plan/gate agreement) ===',
    `cases                 ${report.cases}`,
    `agreed                ${report.agreed}/${report.cases}`,
    `agreement             ${(report.planAgreement * 100).toFixed(0)}%`,
    ...report.casesWithIssues.map((entry) =>
      `  ! ${entry.id}: verdict ${entry.actual} (expected ${entry.expected}), plan [${entry.planIds.join(', ')}]: ${entry.issues.join(' ')}`),
    '',
  ].join('\n');
}

function comparisonText(current: SpineReport, previous: SpineReport): string {
  return [
    '',
    '=== Against saved spine baseline ===',
    `saved at              ${previous.generatedAt}`,
    `agreed                ${previous.agreed}/${previous.cases} -> ${current.agreed}/${current.cases}`,
    '',
  ].join('\n');
}

async function main(): Promise<void> {
  const report = await runSpine();
  console.log(reportText(report));

  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));

  const savePath = flag('--save');
  if (savePath) {
    const target = resolve(savePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`saved spine baseline to ${target}`);
  }

  const comparePath = flag('--compare');
  if (comparePath) {
    const previous = JSON.parse(readFileSync(resolve(comparePath), 'utf8')) as SpineReport;
    console.log(comparisonText(report, previous));
  }

  if (report.agreed !== report.cases) {
    console.error('FAILED: the plan the panel renders and the plan the gate verifies disagree.');
    process.exitCode = 1;
    return;
  }
  console.log('Plan and gate agree on every case.\n');
}

void main();
