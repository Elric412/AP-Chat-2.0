/**
 * Task Control Plane — real-model evaluation entry point.
 *
 * Usage:
 *   npm run eval:task-control -- --provider openai --model gpt-4o-mini
 *   npm run eval:task-control -- --provider anthropic --model claude-3-5-haiku-latest
 *
 * Without `--provider`/`--model` the script prints usage and exits 0. Without a
 * provider key it prints what is missing and exits 0: a skipped evaluation is
 * not a passing one, and the report never says otherwise.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import {
  createProviderEvalModel,
  runModelEval,
  type EvalCase,
} from '../src/bench/task-control/model-eval';
import type { ProviderId } from '../src/types/models';

const CASES: EvalCase[] = [
  {
    id: 'write-report',
    goal: 'Write report.md containing a one-paragraph summary of HTTP 429 and one mitigation. Use write_file.',
    requiredTools: ['write_file'],
  },
  {
    id: 'read-then-write',
    goal: 'Read notes.md with read_file, then write summary.json with write_file containing the summary. Use both tools.',
    requiredTools: ['read_file', 'write_file'],
  },
  {
    id: 'run-then-report',
    goal: 'Run the test suite with run_terminal_command, then write test-report.md with write_file describing the result. Use both tools.',
    requiredTools: ['run_terminal_command', 'write_file'],
  },
];

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function keyFor(provider: ProviderId): string | undefined {
  switch (provider) {
    case 'openai':
      return process.env.OPENAI_API_KEY;
    case 'anthropic':
      return process.env.ANTHROPIC_API_KEY;
    case 'google':
      return process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY;
    default:
      return undefined;
  }
}

const provider = arg('--provider') as ProviderId | undefined;
const model = arg('--model');

if (!provider || !model) {
  console.log('Task Control Plane — real-model evaluation');
  console.log('');
  console.log('No provider was given, so nothing was run and no numbers were produced.');
  console.log('');
  console.log('Run it against a real model with:');
  console.log('  npm run eval:task-control -- --provider openai --model gpt-4o-mini');
  console.log('  npm run eval:task-control -- --provider anthropic --model claude-3-5-haiku-latest');
  console.log('');
  console.log('The deterministic suite is unchanged: npm run bench:task-control');
  process.exit(0);
}

const apiKey = keyFor(provider);
if (!apiKey) {
  const envName = provider === 'google' ? 'GOOGLE_API_KEY (or GEMINI_API_KEY)' : `${provider.toUpperCase()}_API_KEY`;
  console.log(`Skipped: ${envName} is not set, so no model was called and no result was produced.`);
  process.exit(0);
}

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());

const evalModel = createProviderEvalModel({ provider, model, apiKey });
const report = await runModelEval(CASES, evalModel, controller.signal);
const percent = (value: number, total: number) => (total === 0 ? 'n/a' : `${Math.round((value / total) * 100)}%`);

console.log(`Task Control Plane real-model evaluation (${report.model})`);
console.log(`Cases: ${report.cases}`);
console.log('');
console.log('Arm      Correct   False success');
console.log(`legacy   ${percent(report.legacy.correct, report.cases).padEnd(9)} ${report.legacy.falseSuccess}`);
console.log(`control  ${percent(report.control.correct, report.cases).padEnd(9)} ${report.control.falseSuccess}`);
console.log('');
for (const row of report.rows) {
  console.log(
    `- ${row.id}: truth=${row.trulyComplete ? 'complete' : 'incomplete'} `
    + `legacy=${row.legacy.passed ? 'pass' : 'fail'}${row.legacy.correct ? '' : ' (wrong)'} `
    + `control=${row.control.passed ? 'pass' : 'fail'}${row.control.correct ? '' : ' (wrong)'} `
    + `evidence=${row.control.evidenceBehindClaims}`,
  );
}

const jsonPath = arg('--json');
if (jsonPath) {
  const directory = jsonPath.replace(/\/[^/]*$/, '');
  if (directory && directory !== jsonPath && !existsSync(directory)) mkdirSync(directory, { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\nWrote ${jsonPath}`);
}

if (report.control.falseSuccess > 0) {
  console.error('FAILED: the control plane reported a false success.');
  process.exitCode = 1;
}
