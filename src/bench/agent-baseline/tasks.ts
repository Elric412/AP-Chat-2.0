/**
 * Agent Mode baseline — the 20 scripted multi-step tasks.
 *
 * These are the fixed denominator for the reliability target: the same 20 goals
 * run through the real `runAgent` loop on every measurement, so "10× fewer
 * turns" is a comparison against a stable baseline rather than an impression.
 *
 * The model is scripted (there is no provider key in CI); the loop, tool
 * dispatch, plan validation and plan events are the real ones. A scripted model
 * is the only part that cannot regress, which is exactly why the measured
 * quantity is the *runtime's* behaviour: does a failed call reach the model
 * again, does the plan end consistent, how many turns does the work take.
 */

import type { ToolCall } from '../../types/messages';

export interface BaselineFailure {
  tool: string;
  args: Record<string, unknown>;
  /** The real boundary message the tool layer returns for this call. */
  message: string;
}

export interface BaselineCall {
  tool: string;
  args: Record<string, unknown>;
  /** Retry arguments after a failure — a recovery path the model can take. */
  retry?: Record<string, unknown>;
}

export interface BaselineTask {
  id: string;
  goal: string;
  tools: string[];
  calls: BaselineCall[];
  failures?: BaselineFailure[];
}

/** Files + shell + code, the shape of most real Agent-mode work. */
const WORK_TOOLS = ['update_plan', 'list_files', 'read_file', 'write_file', 'edit_file', 'run_shell', 'run_code'];
/** Research-shaped work. */
const RESEARCH_TOOLS = ['update_plan', 'web_search', 'web_open', 'read_file', 'write_file'];

const MISSING_SESSION =
  'No sandbox session exists in this chat yet, so "data.csv" cannot be read. The sandbox filesystem starts empty and does not contain the user\'s project files: create the file with write_file (or run_code) first, then read it.';
const TIER_REFUSAL = [
  '[tier-1 required] This shell request cannot run in the local sandbox: the request needs network egress, which Tier 0 strips.',
  'Tier 0 supports Python and JavaScript with no network, native processes or TypeScript compilation.',
  'No remote execution relay is configured for this session, so the request was NOT run.',
  'Recover in this chat: Do the same step with run_code (Python or JavaScript reads and writes the same /sandbox files), or make separate run_shell calls using only the supported commands.',
  'This is a sandbox tier limit, not a permission problem: do not ask the user to approve it, and do not retry the same call.',
].join('\n');

function fileTask(id: string, goal: string, path: string): BaselineTask {
  return {
    id,
    goal,
    tools: WORK_TOOLS,
    calls: [
      { tool: 'list_files', args: {} },
      { tool: 'read_file', args: { path: 'notes.md' } },
      { tool: 'write_file', args: { path, content: `# ${id}\n\nDone.\n` } },
    ],
  };
}

export const BASELINE_TASKS: BaselineTask[] = [
  fileTask('report-csv', 'Summarise the CSV in notes.md into report.md.', 'report.md'),
  fileTask('cleanup-dir', 'Tidy the workspace and write a summary file.', 'summary.md'),
  fileTask('rename-output', 'Rename the output file and write an index.', 'index.md'),
  fileTask('extract-table', 'Extract the table from notes.md into table.md.', 'table.md'),
  fileTask('convert-json', 'Convert notes.md into a JSON summary file.', 'summary.json'),

  {
    id: 'run-tests',
    goal: 'Run the test command and write the result to a file.',
    tools: WORK_TOOLS,
    calls: [
      { tool: 'run_shell', args: { command: 'ls -la' } },
      { tool: 'run_shell', args: { command: 'python -c "print(2+2)"' } },
      { tool: 'write_file', args: { path: 'test-output.txt', content: '4\n' } },
    ],
  },
  {
    id: 'compute-mean',
    goal: 'Compute the mean of the numbers and save it.',
    tools: WORK_TOOLS,
    calls: [
      { tool: 'read_file', args: { path: 'numbers.csv' } },
      { tool: 'run_code', args: { language: 'python', code: 'print(sum([1,2,3]) / 3)' } },
      { tool: 'write_file', args: { path: 'mean.txt', content: '2.0\n' } },
    ],
  },
  {
    id: 'chain-commands',
    goal: 'Create an output directory and write a file into it.',
    tools: WORK_TOOLS,
    calls: [
      { tool: 'run_shell', args: { command: 'mkdir -p out && echo hi > out/a.txt' } },
      { tool: 'read_file', args: { path: 'out/a.txt' } },
      { tool: 'write_file', args: { path: 'out/b.txt', content: 'done\n' } },
    ],
  },
  {
    id: 'patch-file',
    goal: 'Fix the typo in notes.md.',
    tools: WORK_TOOLS,
    calls: [
      { tool: 'read_file', args: { path: 'notes.md' } },
      { tool: 'edit_file', args: { path: 'notes.md', target: 'teh', replacement: 'the' } },
      { tool: 'run_shell', args: { command: 'grep the notes.md' } },
    ],
  },
  {
    id: 'batch-write',
    goal: 'Write three small files.',
    tools: WORK_TOOLS,
    calls: [
      { tool: 'write_file', args: { path: 'a.txt', content: 'a' } },
      { tool: 'write_file', args: { path: 'b.txt', content: 'b' } },
      { tool: 'write_file', args: { path: 'c.txt', content: 'c' } },
    ],
  },

  {
    id: 'research-brief',
    goal: 'Research the latest release notes and write a brief.',
    tools: RESEARCH_TOOLS,
    calls: [
      { tool: 'web_search', args: { query: 'latest release notes' } },
      { tool: 'web_open', args: { handle: 'r_1' } },
      { tool: 'write_file', args: { path: 'brief.md', content: '# Brief\n\nCited.\n' } },
    ],
  },
  {
    id: 'compare-sources',
    goal: 'Compare two sources and write the differences.',
    tools: RESEARCH_TOOLS,
    calls: [
      { tool: 'web_search', args: { query: 'release A changelog', queries: ['release A', 'release B'] } },
      { tool: 'web_open', args: { handle: 'r_2' } },
      { tool: 'write_file', args: { path: 'diff.md', content: '# Differences\n' } },
    ],
  },
  {
    id: 'cite-claims',
    goal: 'Collect three cited claims into a file.',
    tools: RESEARCH_TOOLS,
    calls: [
      { tool: 'web_search', args: { query: 'benchmark results 2026' } },
      { tool: 'web_open', args: { handle: 'r_3' } },
      { tool: 'write_file', args: { path: 'claims.md', content: '- claim (url)\n' } },
    ],
  },
  {
    id: 'answer-from-page',
    goal: 'Answer a question from a page and save the answer.',
    tools: RESEARCH_TOOLS,
    calls: [
      { tool: 'web_search', args: { query: 'pricing page' } },
      { tool: 'web_open', args: { handle: 'r_4' } },
      { tool: 'write_file', args: { path: 'answer.md', content: 'It costs X.\n' } },
    ],
  },
  {
    id: 'research-then-code',
    goal: 'Research the API then call it from a script.',
    tools: [...RESEARCH_TOOLS, 'run_code'],
    calls: [
      { tool: 'web_search', args: { query: 'api reference' } },
      { tool: 'web_open', args: { handle: 'r_5' } },
      { tool: 'run_code', args: { language: 'python', code: 'print("parsed docs")' } },
    ],
  },

  {
    id: 'recover-missing-file',
    goal: 'Read the data file and summarise it.',
    tools: WORK_TOOLS,
    calls: [
      { tool: 'read_file', args: { path: 'data.csv' }, retry: { path: 'notes.md' } },
      { tool: 'write_file', args: { path: 'summary.md', content: '# Summary\n' } },
      { tool: 'list_files', args: {} },
    ],
    failures: [{ tool: 'read_file', args: { path: 'data.csv' }, message: MISSING_SESSION }],
  },
  {
    id: 'recover-tier-refusal',
    goal: 'Fetch a URL and save the body.',
    tools: WORK_TOOLS,
    calls: [
      { tool: 'run_shell', args: { command: 'curl https://example.com' }, retry: { command: 'ls' } },
      { tool: 'run_code', args: { language: 'python', code: 'print("offline copy")' } },
      { tool: 'write_file', args: { path: 'body.txt', content: 'offline copy\n' } },
    ],
    failures: [{ tool: 'run_shell', args: { command: 'curl https://example.com' }, message: TIER_REFUSAL }],
  },
  {
    id: 'recover-bad-edit',
    goal: 'Patch the config and verify it.',
    tools: WORK_TOOLS,
    calls: [
      { tool: 'edit_file', args: { path: 'config.json', target: 'nope', replacement: 'x' }, retry: { path: 'config.json', target: 'old', replacement: 'new' } },
      { tool: 'read_file', args: { path: 'config.json' } },
      { tool: 'run_shell', args: { command: 'grep new config.json' } },
    ],
    failures: [{
      tool: 'edit_file',
      args: { path: 'config.json', target: 'nope', replacement: 'x' },
      message: 'Edit rejected for config.json: the target matched 0 times. Read the file first and copy the exact text to replace.',
    }],
  },
  {
    id: 'two-failures-one-run',
    goal: 'Read two files, tolerating one miss each.',
    tools: WORK_TOOLS,
    calls: [
      { tool: 'read_file', args: { path: 'a.csv' }, retry: { path: 'notes.md' } },
      { tool: 'read_file', args: { path: 'b.csv' }, retry: { path: 'notes.md' } },
      { tool: 'write_file', args: { path: 'both.md', content: '# Both\n' } },
    ],
    failures: [
      { tool: 'read_file', args: { path: 'a.csv' }, message: MISSING_SESSION },
      { tool: 'read_file', args: { path: 'b.csv' }, message: MISSING_SESSION },
    ],
  },
  {
    id: 'recover-shell-pipe',
    goal: 'List the largest files without a pipe.',
    tools: WORK_TOOLS,
    calls: [
      { tool: 'run_shell', args: { command: 'ls | head' }, retry: { command: 'ls' } },
      { tool: 'run_shell', args: { command: 'head -n 5 notes.md' } },
      { tool: 'write_file', args: { path: 'largest.md', content: '# Largest\n' } },
    ],
    failures: [{
      tool: 'run_shell',
      args: { command: 'ls | head' },
      message: 'Pipes are not supported: the sandbox has no shell, so `|` cannot feed one command into the next. Use the file-reading command directly instead (`head -n 20 file`, `grep pattern file`, `sort file`), or use run_code with Python/JavaScript to process the output. Nothing was run.',
    }],
  },
];

export interface ScriptedTurn {
  kind: 'call' | 'answer';
  tool?: string;
  args?: Record<string, unknown>;
  text?: string;
}

/**
 * The turns one scripted model takes for a task: plan, then each call with its
 * retry, marking progress after every call, then a final all-done plan and an
 * answer. Nothing here is provider-specific; it is the shape a competent model
 * follows when the AGENT_DIRECTIVE is honoured.
 */
export function scriptedTurns(task: BaselineTask): ScriptedTurn[] {
  const progress = [
    { id: 'investigate', title: 'Inspect the inputs', status: 'active' as const },
    { id: 'execute', title: 'Do the work', status: 'pending' as const },
    { id: 'verify', title: 'Verify the result', status: 'pending' as const },
  ];
  const turns: ScriptedTurn[] = [{ kind: 'call', tool: 'update_plan', args: { steps: progress } }];

  task.calls.forEach((call, index) => {
    const failed = task.failures?.some(
      (failure) => failure.tool === call.tool && JSON.stringify(failure.args) === JSON.stringify(call.args),
    );
    if (failed) turns.push({ kind: 'call', tool: call.tool, args: call.args });
    turns.push({ kind: 'call', tool: call.tool, args: call.retry ?? call.args });

    const steps = progress.map((step, position) => ({
      ...step,
      status: position <= index ? ('done' as const) : position === index + 1 ? ('active' as const) : ('pending' as const),
    }));
    turns.push({ kind: 'call', tool: 'update_plan', args: { steps } });
  });

  turns.push({
    kind: 'call',
    tool: 'update_plan',
    args: { steps: progress.map((step) => ({ ...step, status: 'done' as const })) },
  });
  turns.push({ kind: 'answer', text: `Completed ${task.id}.` });
  return turns;
}

export function callSignature(call: Pick<ToolCall, 'toolName' | 'arguments'>): string {
  return `${call.toolName}:${JSON.stringify(call.arguments ?? {})}`;
}
