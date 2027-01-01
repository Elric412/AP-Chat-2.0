/**
 * P1 disclosure benchmark.
 *
 * Measures, on this repo's own catalog shape:
 *  - tool-schema tokens per request: static all-tools vs stage-0 catalog;
 *  - retrieval recall@8 and precision@8 on synthetic tasks with near-negative
 *    tool names — the case a flat list gets wrong.
 *
 * No provider calls. Numbers are local token estimates, labelled as such.
 */

import {
  buildToolCatalogEntry,
  buildCatalog,
  catalogStage0,
  matchCatalog,
  renderCatalog,
  revealEntries,
} from '../src/tools/catalog';
import type { ToolDefinition } from '../src/types/tools';

function definition(name: string, description: string): ToolDefinition {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace path.' },
        query: { type: 'string', description: 'Search text.' },
      },
      required: ['path'],
    },
    requiresApproval: false,
    sideEffect: 'none',
    parallelSafe: true,
    timeoutMs: 10_000,
    retryPolicy: { maxAttempts: 1, retryable: false, idempotent: true },
  };
}

const BASE = [
  definition('read_file', 'Read a file from the workspace and return its text.'),
  definition('write_file', 'Write text to a workspace file.'),
  definition('edit_file', 'Replace an exact string in a workspace file.'),
  definition('list_files', 'List files and folders in the workspace.'),
  definition('read_spill', 'Read a paged tool output by spill id.'),
  definition('web_search', 'Search the web and return sources.'),
  definition('update_plan', 'Record the task plan and step status.'),
  definition('run_code', 'Run code in the sandbox.'),
  definition('memory_save', 'Save a durable memory record.'),
  definition('memory_search', 'Search durable memory records.'),
  definition('load_skill', 'Load the full instructions of a skill.'),
];

/** Synthetic MCP-like catalog: near-negative names around the base tools. */
const NOISE: ToolDefinition[] = [];
for (let i = 0; i < 180; i++) {
  const family = i % 6;
  const name = family === 0
    ? `read_file_${i}`
    : family === 1
      ? `file_reader_${i}`
      : family === 2
        ? `write_sheet_${i}`
        : family === 3
          ? `search_issues_${i}`
          : family === 4
            ? `read_spill_meta_${i}`
            : `web_fetch_page_${i}`;
  NOISE.push(definition(name, family === 0
    ? `Read file number ${i} from a remote document store.`
    : `Auxiliary capability ${i} for ${family === 2 ? 'spreadsheet writes' : family === 3 ? 'issue search' : 'remote reading'}.`));
}

const definitions = [...BASE, ...NOISE];
const scope = { tenantId: 'bench', authScope: 'bench', workspaceId: 'bench' };
const entries = definitions.map((entry) => buildToolCatalogEntry(entry, true));
const catalog = buildCatalog({ scope, serverId: 'bench', version: '1', entries });

function tokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function schemaText(defs: readonly ToolDefinition[]): string {
  return defs.map((def) => `${def.name} ${def.description} ${JSON.stringify(def.parameters)}`).join('\n');
}

const staticTokens = tokens(schemaText(definitions));
const stage0Tokens = tokens(renderCatalog(catalogStage0(catalog.entries)));
const top2 = matchCatalog(catalog.entries, 'read the spilled output of a long tool result', 2);
const revealed = revealEntries(catalog.entries, top2.map((match) => match.entry.id));
const stage2Tokens = tokens(`${renderCatalog(catalogStage0(catalog.entries))}\n${schemaText(
  revealed.entries.flatMap((entry) => (entry.definition ? [entry.definition] : [])),
)}`);

type Task = { query: string; expected: string; forbidden: string[] };
const tasks: Task[] = [
  { query: 'read the overflowed output of a long tool result', expected: 'read_spill', forbidden: ['read_spill_meta_'] },
  { query: 'search the web for a source', expected: 'web_search', forbidden: ['web_fetch_page_'] },
  { query: 'save a durable preference', expected: 'memory_save', forbidden: ['memory_search'] },
  { query: 'replace an exact string in a file', expected: 'edit_file', forbidden: ['write_file'] },
  { query: 'list workspace files', expected: 'list_files', forbidden: ['read_file'] },
  { query: 'record the plan step', expected: 'update_plan', forbidden: [] },
];

let hits = 0;
let precisionSum = 0;
const rows: string[] = [];
for (const task of tasks) {
  const matches = matchCatalog(catalog.entries, task.query, 8);
  const names = matches.map((match) => match.entry.name);
  const hit = names[0] === task.expected || names.includes(task.expected);
  if (hit) hits += 1;
  const relevant = names.filter((name) => name === task.expected).length;
  precisionSum += relevant / Math.max(1, names.length);
  const bad = task.forbidden.filter((prefix) => names.some((name) => name.startsWith(prefix)));
  rows.push(`| ${task.query} | ${task.expected} | ${hit ? 'yes' : 'no'} | ${bad.length === 0 ? 'clean' : `leaked ${bad.join(',')}`} |`);
}

const recall = hits / tasks.length;
const precision = precisionSum / tasks.length;
console.log('P1 disclosure benchmark (local estimates, no provider calls)');
console.log(`catalog size            : ${definitions.length} tools`);
console.log(`static all-schema tokens: ${staticTokens}`);
console.log(`stage-0 catalog tokens  : ${stage0Tokens}`);
console.log(`stage-0 + 2 schemas     : ${stage2Tokens}`);
console.log(`schema-token reduction  : ${(100 * (1 - stage0Tokens / staticTokens)).toFixed(1)}% at stage 0, ${(100 * (1 - stage2Tokens / staticTokens)).toFixed(1)}% after loading two`);
console.log(`recall@8                : ${(recall * 100).toFixed(1)}%`);
console.log(`precision@8             : ${(precision * 100).toFixed(1)}%`);
console.log('');
console.log('| task | expected | top-8 hit | near-negative leakage |');
console.log('|---|---|---|---|');
for (const row of rows) console.log(row);
