/**
 * Weak-model tool-emission benchmark.
 *
 * This measures the one thing the fallback wiring can regress: how often the
 * call a weak model actually emits survives to an executable invocation. The
 * corpus is fixed and handwritten in the shapes weak models produce — casing,
 * snake_case, aliases, near-misses, wrappers, trailing commas, string enums —
 * plus two emissions that must be refused.
 *
 * Two pipelines run over the same corpus:
 *   legacy   `normalizeAndValidateToolCall` — the path in production before the
 *            proposal compiler existed, and the behaviour the aliases were
 *            preserved from.
 *   compiled `compileProposal` over the candidate table the agent loop builds,
 *            which is the path in production now.
 *
 * It is a regression gauge on name/argument normalisation, not a claim about a
 * model's quality: no provider is called, and no score here is a success rate
 * for any model.
 *
 *   npx tsx scripts/tool-resolution-benchmark.ts
 */

import { selectTools } from '../src/tools/registry';
import { getToolContract } from '../src/tools/tool-contract';
import { candidateTableFromDefinitions } from '../src/tools/capability-resolver';
import { compileProposal } from '../src/agent/proposal';
import { normalizeAndValidateToolCall } from '../src/agent/validate';

interface Emission {
  label: string;
  toolName: string;
  arguments?: unknown;
  rawArguments?: string;
  /** Canonical tool the emission must reach, or null when it must be refused. */
  expect: string | null;
}

const CASES: Emission[] = [
  { label: 'exact name', toolName: 'web_search', arguments: { query: 'cpu prices' }, expect: 'web_search' },
  { label: 'case + underscore', toolName: 'Web_Search', arguments: { query: 'cpu prices' }, expect: 'web_search' },
  { label: 'known alias', toolName: 'search_web', arguments: { query: 'cpu prices' }, expect: 'web_search' },
  { label: 'near-miss spelling', toolName: 'web_serch', arguments: { query: 'cpu prices' }, expect: 'web_search' },
  { label: 'shell alias', toolName: 'bash', arguments: { command: 'ls' }, expect: 'run_shell' },
  { label: 'shell casing', toolName: 'Run_Shell', arguments: { command: 'ls' }, expect: 'run_shell' },
  { label: 'file alias', toolName: 'cat', arguments: { path: 'notes.txt' }, expect: 'read_file' },
  { label: 'argument key casing', toolName: 'read_file', arguments: { File_Path: 'notes.txt' }, expect: 'read_file' },
  {
    label: 'wrapped arguments',
    toolName: 'web_search',
    rawArguments: '{"arguments":{"query":"cpu prices"}}',
    expect: 'web_search',
  },
  {
    label: 'trailing comma json',
    toolName: 'web_search',
    rawArguments: '{"query":"cpu prices",}',
    expect: 'web_search',
  },
  { label: 'enum casing', toolName: 'run_code', arguments: { code: 'print(1)', language: 'PYTHON' }, expect: 'run_code' },
  { label: 'unknown capability', toolName: 'wire_transfer', arguments: { amount: 10 }, expect: null },
  { label: 'invented name', toolName: 'do_everything', arguments: {}, expect: null },
];

const selection = selectTools({ webSearchEnabled: true, sandboxEnabled: true, memoryEnabled: true });
const availableTools = selection.definitions;
const table = candidateTableFromDefinitions(availableTools);

interface Row {
  label: string;
  expect: string | null;
  legacy: string | null;
  compiled: string | null;
  legacyOk: boolean;
  compiledOk: boolean;
  repairs: string[];
}

const rows: Row[] = CASES.map((testCase) => {
  const legacyResult = normalizeAndValidateToolCall(
    {
      toolName: testCase.toolName,
      arguments: testCase.arguments,
      ...(testCase.rawArguments !== undefined ? { rawArguments: testCase.rawArguments } : {}),
    },
    availableTools,
  );
  const legacy = legacyResult.ok ? legacyResult.toolDefinition?.name ?? null : null;

  const compiledResult = compileProposal({
    calls: [{
      toolName: testCase.toolName,
      arguments: testCase.arguments,
      ...(testCase.rawArguments !== undefined ? { rawArguments: testCase.rawArguments } : {}),
    }],
    table,
    availableTools,
  });
  const compiled = compiledResult.proposal.type === 'INVOKE' ? compiledResult.proposal.toolName : null;

  return {
    label: testCase.label,
    expect: testCase.expect,
    legacy,
    compiled,
    legacyOk: legacy === testCase.expect,
    compiledOk: compiled === testCase.expect,
    repairs: compiledResult.proposal.type === 'INVOKE'
      ? compiledResult.proposal.repairs.map((repair) => repair.repairType)
      : compiledResult.diagnostics.map((diagnostic) => diagnostic.code),
  };
});

const pad = (value: string, width: number) => value.padEnd(width).slice(0, width);
const reached = (value: string | null) => value ?? '(refused)';

console.log(`${pad('case', 24)}${pad('expected', 14)}${pad('legacy', 14)}${pad('compiled', 14)}repairs`);
console.log('-'.repeat(92));
for (const row of rows) {
  const mark = row.compiledOk ? ' ' : '!';
  console.log(
    `${pad(row.label, 24)}${pad(row.expect ?? '(refuse)', 14)}${pad(reached(row.legacy), 14)}${pad(reached(row.compiled), 14)}`
    + `${mark}${row.repairs.join(',') || '-'}`,
  );
}

/*
 * The contract projection is pure over an immutable spec, so it is cached. It
 * used to be recomputed — sha256 over each full schema — once per tool per turn
 * (candidate table) and again on every tool call, which made dispatch cost grow
 * with the size of the catalog. Identity is the observable form of that cache.
 */
const projectedOnce = getToolContract('web_search');
const projectedAgain = getToolContract('web_search');
if (!projectedOnce || projectedOnce !== projectedAgain) {
  console.error('regression: tool contracts are re-projected on every lookup instead of reused');
  process.exitCode = 1;
}

const legacyValid = rows.filter((row) => row.legacyOk).length;
const compiledValid = rows.filter((row) => row.compiledOk).length;
console.log('');
console.log(`correct outcomes — legacy ${legacyValid}/${rows.length}, compiled ${compiledValid}/${rows.length}`);

if (compiledValid < legacyValid) {
  console.error('regression: the compiled path is worse than the validator it replaced on this corpus');
  process.exitCode = 1;
} else if (rows.some((row) => !row.compiledOk)) {
  console.error('some emissions are still not handled correctly; see rows marked !');
  process.exitCode = 1;
}
