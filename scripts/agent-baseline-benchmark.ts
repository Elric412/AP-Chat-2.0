/**
 * Agent Mode baseline — measurable reliability numbers.
 *
 * Run:  npm run bench:agent
 * Save: npm run bench:agent -- --save bench/agent-baseline.json
 * Diff: npm run bench:agent -- --compare bench/agent-baseline.json
 *
 * The report is the baseline for the order-of-magnitude target: turns-to-done
 * across 20 fixed tasks, error recovery in those tasks, the 155-case tool fault
 * matrix (every registered tool × five fault modes) with zero unactionable error
 * messages allowed, and the same 20 tasks through both tool-exposure profiles
 * (the disclosed profile is opt-in in production; the gate runs it explicitly).
 *
 * It is deterministic and needs no provider key: the model is scripted, while
 * the loop, validation, plan store and tool executors are the real ones.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { enableMapSet } from 'immer';
import { runBaseline, type BaselineReport } from '../src/bench/agent-baseline/harness';

// The app's browser bootstrap enables Immer's Map/Set support (src/main.tsx);
// the benchmark drives the real app store, so it needs the same setup.
enableMapSet();

function flag(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  return process.argv[index + 1] ?? null;
}

function reportText(report: BaselineReport): string {
  const { tasks, matrix, disclosure } = report;
  const { full, disclosed } = disclosure.profiles;
  const parity = disclosure.parity;
  return [
    '',
    '=== Agent Mode baseline ===',
    `tasks                 ${tasks.count}`,
    `finished              ${tasks.finished}/${tasks.count}`,
    `plan consistent       ${tasks.planConsistent}/${tasks.count}`,
    `median turns          ${tasks.medianTurns}   (total ${tasks.totalTurns})`,
    `tool errors           ${tasks.toolErrors}`,
    `recovered             ${tasks.recovered}`,
    `unactionable          ${tasks.unattributed}`,
    '',
    `=== Tool fault matrix (${matrix.tools} tools × ${matrix.modes.length} modes) ===`,
    `cases                 ${matrix.cases}`,
    `executed              ${matrix.executed}   environment-bound ${matrix.environment}`,
    `successes             ${matrix.successes}`,
    `errors                ${matrix.errors}`,
    `unactionable          ${matrix.unactionable}`,
    ...matrix.failures.map((entry) => `  ! ${entry.tool}/${entry.mode}: ${entry.text.slice(0, 220)}`),
    '',
    '=== Progressive tool disclosure (same 20 tasks, both profiles) ===',
    `schema tokens         ${disclosure.schema.tokensFull} (${disclosure.schema.toolsFull} tools) -> ${disclosure.schema.tokensOffered} (${disclosure.schema.toolsOffered} offered)  saved ${disclosure.schema.saved}`,
    `finished              ${full.finished}/${full.count} -> ${disclosed.finished}/${disclosed.count}`,
    `plan consistent       ${full.planConsistent}/${full.count} -> ${disclosed.planConsistent}/${disclosed.count}`,
    `discovery turns       ${disclosed.discoveries}`,
    `total turns           ${full.totalTurns} -> ${disclosed.totalTurns}`,
    `median turns          ${full.medianTurns} -> ${disclosed.medianTurns}`,
    `unactionable          ${full.unattributed} -> ${disclosed.unattributed}`,
    `parity                ${parity.ok ? 'OK' : 'FAILED'}`,
    '',
  ].join('\n');
}

function comparisonText(current: BaselineReport, previous: BaselineReport): string {
  const ratio = (before: number, after: number): string => (
    after > 0 ? `${(before / after).toFixed(2)}x faster` : `${before} -> ${after}`
  );
  return [
    '',
    '=== Against saved baseline ===',
    `saved at              ${previous.generatedAt}`,
    `median turns          ${previous.tasks.medianTurns} -> ${current.tasks.medianTurns}  (${ratio(previous.tasks.medianTurns, current.tasks.medianTurns)})`,
    `total turns           ${previous.tasks.totalTurns} -> ${current.tasks.totalTurns}`,
    `unactionable (tasks)  ${previous.tasks.unattributed} -> ${current.tasks.unattributed}`,
    `unactionable (matrix) ${previous.matrix.unactionable} -> ${current.matrix.unactionable}`,
    '',
  ].join('\n');
}

async function main(): Promise<void> {
  const report = await runBaseline();
  console.log(reportText(report));

  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));

  const savePath = flag('--save');
  if (savePath) {
    const target = resolve(savePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`saved baseline to ${target}`);
  }

  const comparePath = flag('--compare');
  if (comparePath) {
    const previous = JSON.parse(readFileSync(resolve(comparePath), 'utf8')) as BaselineReport;
    console.log(comparisonText(report, previous));
  }

  const failures: string[] = [];
  if (report.tasks.finished !== report.tasks.count) {
    failures.push(`${report.tasks.count - report.tasks.finished} task(s) did not finish`);
  }
  if (report.tasks.planConsistent !== report.tasks.count) {
    failures.push(`${report.tasks.count - report.tasks.planConsistent} task(s) ended with an inconsistent plan`);
  }
  if (report.tasks.unattributed > 0) failures.push(`${report.tasks.unattributed} unactionable task tool error(s)`);
  if (report.matrix.unactionable > 0) failures.push(`${report.matrix.unactionable} unactionable matrix error(s)`);
  if (!report.disclosure.parity.ok) {
    const parity = report.disclosure.parity;
    if (!parity.finished) failures.push('disclosed profile finished fewer tasks than the full profile');
    if (!parity.planConsistent) failures.push('disclosed profile ended runs with fewer consistent plans');
    if (!parity.unactionable) failures.push('disclosed profile produced unactionable errors');
    if (!parity.fewerTokens) failures.push('disclosed profile did not reduce offered schema tokens');
  }

  if (failures.length > 0) {
    console.error('FAILED:');
    for (const failure of failures) console.error(` - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log('All Agent Mode baseline guards passed.\n');
}

void main();
