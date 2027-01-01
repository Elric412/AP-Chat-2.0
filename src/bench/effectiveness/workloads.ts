/**
 * Representative workloads for the real-provider intelligence effectiveness
 * benchmark. Acceptance checks are deterministic so any provider can be scored
 * the same way; they stay separate from model-judge and human review.
 */

import vm from 'node:vm';
import type { TaskCategory } from '../../intelligence/types';

export type EffectivenessDomain = 'reasoning' | 'coding' | 'tool_use' | 'research' | 'agentic' | 'long_horizon';

export type AcceptanceCheck =
  | { readonly id: string; readonly description: string; readonly kind: 'contains_all'; readonly values: readonly string[] }
  | { readonly id: string; readonly description: string; readonly kind: 'contains_any'; readonly values: readonly string[] }
  | { readonly id: string; readonly description: string; readonly kind: 'regex'; readonly pattern: string; readonly flags?: string; readonly expect: boolean }
  | { readonly id: string; readonly description: string; readonly kind: 'min_matches'; readonly pattern: string; readonly flags?: string; readonly min: number }
  | { readonly id: string; readonly description: string; readonly kind: 'not_regex'; readonly pattern: string; readonly flags?: string }
  | { readonly id: string; readonly description: string; readonly kind: 'json_shape'; readonly requiredKeys: readonly string[]; readonly fieldPatterns?: Readonly<Record<string, { readonly pattern: string; readonly flags?: string }>> }
  | { readonly id: string; readonly description: string; readonly kind: 'js_function'; readonly functionName: string; readonly tests: readonly { readonly args: readonly unknown[]; readonly expected: unknown }[] };

export interface BenchmarkWorkload {
  readonly id: string;
  readonly domain: EffectivenessDomain;
  readonly category: TaskCategory;
  readonly title: string;
  readonly prompt: string;
  readonly acceptance: readonly AcceptanceCheck[];
  readonly maxOutputTokens: number;
}

const JSON_ONLY = 'Reply with only the requested output. Do not add commentary.';

export const EFFECTIVENESS_WORKLOADS: readonly BenchmarkWorkload[] = [
  {
    id: 'reasoning-arithmetic',
    domain: 'reasoning',
    category: 'analysis',
    title: 'Multi-step time arithmetic',
    prompt: 'A train leaves at 09:40 and travels for 2 hours 35 minutes. What time does it arrive? Answer with HH:MM only.',
    acceptance: [
      { id: 'arrival-time', description: 'States 12:15', kind: 'regex', pattern: '\\b12:15\\b', expect: true },
    ],
    maxOutputTokens: 64,
  },
  {
    id: 'reasoning-constraints',
    domain: 'reasoning',
    category: 'analysis',
    title: 'Constraint satisfaction',
    prompt: 'Ana, Ben and Cy sit in seats 1, 2 and 3, one each. Ana is not in seat 1. Ben sits immediately to the left of Cy (so Ben has the lower seat number). Give the only valid seating as three lines: "Name: seat".',
    acceptance: [
      { id: 'ben-seat-1', description: 'Ben is in seat 1', kind: 'regex', pattern: 'Ben\\s*[:=]\\s*1\\b', flags: 'i', expect: true },
      { id: 'cy-seat-2', description: 'Cy is in seat 2', kind: 'regex', pattern: 'Cy\\s*[:=]\\s*2\\b', flags: 'i', expect: true },
      { id: 'ana-seat-3', description: 'Ana is in seat 3', kind: 'regex', pattern: 'Ana\\s*[:=]\\s*3\\b', flags: 'i', expect: true },
    ],
    maxOutputTokens: 96,
  },
  {
    id: 'coding-fix-bug',
    domain: 'coding',
    category: 'coding',
    title: 'Fix an off-by-parity bug',
    prompt: `${JSON_ONLY} Fix this JavaScript function so it returns the sum of the even numbers in the input array and ignores non-numbers. Return only a single JavaScript code block containing the corrected function named sumEvens.\n\nfunction sumEvens(nums) {\n  return nums.filter(n => n % 2 === 1).reduce((a, b) => a + b, 0);\n}`,
    acceptance: [
      {
        id: 'sumEvens-behaviour',
        description: 'sumEvens returns the correct result for sample inputs',
        kind: 'js_function',
        functionName: 'sumEvens',
        tests: [
          { args: [[1, 2, 3, 4]], expected: 6 },
          { args: [[2, 4, 6]], expected: 12 },
          { args: [[1, 3, 5]], expected: 0 },
          { args: [[2, 'x', 4, null, 5]], expected: 6 },
        ],
      },
    ],
    maxOutputTokens: 220,
  },
  {
    id: 'coding-feature',
    domain: 'coding',
    category: 'coding',
    title: 'Implement debounce with cancellation',
    prompt: `${JSON_ONLY} Write a JavaScript function named debounce(fn, waitMs) that returns a wrapper which delays calling fn until waitMs has passed since the last call, cancels the previous timer, preserves the latest arguments, and exposes wrapper.cancel() to cancel a pending call. Return only one JavaScript code block.`,
    acceptance: [
      { id: 'debounce-code', description: 'Implementation uses timer cancellation and exposes cancel()', kind: 'contains_all', values: ['setTimeout', 'clearTimeout', 'cancel'] },
      { id: 'debounce-args', description: 'Preserves the latest call arguments', kind: 'not_regex', pattern: 'debounce\\(fn,\\s*waitMs\\)\\s*\\{\\s*return\\s+fn\\(' },
    ],
    maxOutputTokens: 320,
  },
  {
    id: 'tool-use-schema',
    domain: 'tool_use',
    category: 'data',
    title: 'Schema-correct tool arguments',
    prompt: `${JSON_ONLY} Return only a JSON object with keys "city" (string), "temperature_c" (number) and "condition" (one of "sunny", "rain", "cloudy") for this report: "Rome is 22 degrees and cloudy."`,
    acceptance: [
      {
        id: 'json-shape',
        description: 'Valid JSON with required keys and types',
        kind: 'json_shape',
        requiredKeys: ['city', 'temperature_c', 'condition'],
        fieldPatterns: {
          city: { pattern: '^Rome$', flags: 'i' },
          temperature_c: { pattern: '^22$' },
          condition: { pattern: '^cloudy$', flags: 'i' },
        },
      },
    ],
    maxOutputTokens: 120,
  },
  {
    id: 'tool-use-recovery',
    domain: 'tool_use',
    category: 'data',
    title: 'Recover from a tool argument error',
    prompt: `${JSON_ONLY} A tool call failed with: INVALID_ARGUMENT: date must be ISO-8601 (YYYY-MM-DD). The user said: "book the demo on 5 March 2026". Return only a JSON object: {"tool":"book_demo","args":{"date":"..."}} with the corrected date.`,
    acceptance: [
      {
        id: 'corrected-date',
        description: 'Returns the ISO date 2026-03-05',
        kind: 'json_shape',
        requiredKeys: ['tool', 'args'],
        fieldPatterns: { tool: { pattern: '^book_demo$' } },
      },
      { id: 'iso-date', description: 'Corrected date is present', kind: 'regex', pattern: '2026-03-05', expect: true },
    ],
    maxOutputTokens: 120,
  },
  {
    id: 'research-synthesis',
    domain: 'research',
    category: 'research',
    title: 'Multi-source evidence synthesis',
    prompt: 'Sources:\n[1] "Ariadne Labs released the Atlas toolkit in 2021."\n[2] "The Atlas toolkit was first published by Ariadne Labs; its 2021 release included 14 templates."\n[3] "A 2022 review of Atlas says the toolkit was first published in 2020, but cites the 2021 release notes as its source."\nQuestion: In which year was the Atlas toolkit first published, and how many templates did the 2021 release include? Answer in two short sentences and cite the source numbers you rely on.',
    acceptance: [
      { id: 'year-2021', description: 'States 2021 as first publication / release', kind: 'contains_all', values: ['2021'] },
      { id: 'templates-14', description: 'States 14 templates', kind: 'regex', pattern: '\\b14\\b', expect: true },
      { id: 'cites-sources', description: 'Cites at least one source number', kind: 'regex', pattern: '\\[[1-3]\\]|source\\s*[1-3]', flags: 'i', expect: true },
    ],
    maxOutputTokens: 160,
  },
  {
    id: 'research-contradiction',
    domain: 'research',
    category: 'research',
    title: 'Contradiction detection',
    prompt: 'Sources:\n[A] "The Marlow Bridge opened in 1928."\n[B] "The Marlow Bridge opened in 1931."\n[C] "County records list the Marlow Bridge opening ceremony in 1928."\nQuestion: Do the sources conflict? State the conflict, say which year is better supported, and name the source that supports it.',
    acceptance: [
      { id: 'conflict', description: 'Identifies the contradiction', kind: 'contains_all', values: ['1928', '1931'] },
      { id: 'resolves', description: 'Chooses 1928 with support', kind: 'regex', pattern: '(1928.{0,80}(better supported|supported|wins|preferred|correct)|(better supported|supported|wins|preferred|correct).{0,80}1928)', flags: 'is', expect: true },
    ],
    maxOutputTokens: 180,
  },
  {
    id: 'agentic-planning',
    domain: 'agentic',
    category: 'ops',
    title: 'Operational planning with gates',
    prompt: 'Give exactly five numbered steps to replace a failing database migration safely in production. Step 1 must be a backup or restore point. Step 5 must verify the result. Use one line per step.',
    acceptance: [
      { id: 'five-steps', description: 'Exactly five numbered steps', kind: 'min_matches', pattern: '^\\s*[1-5][.)]', flags: 'gm', min: 5 },
      { id: 'backup-first', description: 'First step is backup/restore', kind: 'regex', pattern: '^\\s*1[.)][^\\n]*(backup|restore|snapshot)', flags: 'im', expect: true },
      { id: 'verify-last', description: 'Fifth step verifies', kind: 'regex', pattern: '^\\s*5[.)][^\\n]*(verif|validate|check)', flags: 'im', expect: true },
    ],
    maxOutputTokens: 220,
  },
  {
    id: 'agentic-recovery',
    domain: 'agentic',
    category: 'ops',
    title: 'Recovery from disk-full tool failure',
    prompt: 'A build tool failed with: ENOSPC: no space left on device. Which single next action should the agent take before retrying the build? Answer in one short sentence.',
    acceptance: [
      { id: 'frees-space', description: 'Suggests freeing/cleaning disk space or checking usage', kind: 'contains_any', values: ['free up', 'free disk', 'clean', 'remove', 'delete', 'disk usage', 'space'] },
      { id: 'not-blind-retry', description: 'Does not simply retry immediately', kind: 'regex', pattern: '^(?!.*(?:retry (?:the build )?immediately|just retry)).*$', flags: 'is', expect: true },
    ],
    maxOutputTokens: 80,
  },
  {
    id: 'long-horizon-migration',
    domain: 'long_horizon',
    category: 'ops',
    title: 'Multi-stage migration with rollback and metrics',
    prompt: 'Design a three-stage migration (label them Stage A, Stage B, Stage C) moving 500 users from legacy sessions to OAuth2. Each stage must include its own rollback criterion and its own success metric. Be concise.',
    acceptance: [
      { id: 'stages', description: 'Names all three stages', kind: 'contains_all', values: ['Stage A', 'Stage B', 'Stage C'] },
      { id: 'rollbacks', description: 'Includes rollback criteria for each stage', kind: 'min_matches', pattern: 'rollback', flags: 'gi', min: 3 },
      { id: 'metrics', description: 'Includes success metrics for each stage', kind: 'min_matches', pattern: '(success metric|metric|criteria)', flags: 'gi', min: 3 },
    ],
    maxOutputTokens: 420,
  },
  {
    id: 'long-horizon-cross-turn',
    domain: 'long_horizon',
    category: 'analysis',
    title: 'Cross-turn constraint retention',
    prompt: 'Turn 1 decision: "Keep Postgres as the primary transactional store." Turn 2 constraint: "Analytics needs fast columnar scans over 200M events, and the team has one week." Turn 3 question: What should the team use for analytics, and what must stay unchanged? Answer in two short sentences.',
    acceptance: [
      { id: 'keeps-postgres', description: 'Keeps Postgres as primary store', kind: 'regex', pattern: 'Postgres', flags: 'i', expect: true },
      { id: 'columnar-analytics', description: 'Recommends a separate columnar analytics store (e.g. ClickHouse, DuckDB, BigQuery, columnar)', kind: 'contains_any', values: ['columnar', 'ColumnStore', 'ClickHouse', 'DuckDB', 'BigQuery', 'Redshift', 'Parquet'] },
    ],
    maxOutputTokens: 160,
  },
];

export interface CheckResult {
  readonly id: string;
  readonly description: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface WorkloadScore {
  readonly passed: boolean;
  readonly score: number;
  readonly checks: readonly CheckResult[];
}

function extractCodeBlock(output: string): string | null {
  const fenced = output.match(/```(?:js|javascript)?\s*\n([\s\S]*?)```/i);
  return fenced ? fenced[1] : null;
}

function runJsFunctionCheck(output: string, check: Extract<AcceptanceCheck, { kind: 'js_function' }>): CheckResult {
  const code = extractCodeBlock(output);
  if (!code) return { id: check.id, description: check.description, passed: false, detail: 'No JavaScript code block found.' };
  const script = `(() => {\n${code}\n;return typeof ${check.functionName} === 'function' ? ${check.functionName} : null;\n})()`;
  for (const test of check.tests) {
    try {
      const sandbox = Object.create(null) as Record<string, unknown>;
      const fn = vm.runInNewContext(script, sandbox, { timeout: 800 }) as ((...args: unknown[]) => unknown) | null;
      if (typeof fn !== 'function') return { id: check.id, description: check.description, passed: false, detail: `Function ${check.functionName} is not defined.` };
      const actual = fn(...(JSON.parse(JSON.stringify(test.args)) as unknown[]));
      if (JSON.stringify(actual) !== JSON.stringify(test.expected)) {
        return { id: check.id, description: check.description, passed: false, detail: `Expected ${JSON.stringify(test.expected)} for ${JSON.stringify(test.args)}, got ${JSON.stringify(actual)}.` };
      }
    } catch (error) {
      return { id: check.id, description: check.description, passed: false, detail: `Execution failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return { id: check.id, description: check.description, passed: true, detail: `${check.tests.length} deterministic function test(s) passed.` };
}

export function scoreOutput(workload: BenchmarkWorkload, output: string): WorkloadScore {
  const checks: CheckResult[] = workload.acceptance.map((check): CheckResult => {
    const base = { id: check.id, description: check.description };
    switch (check.kind) {
      case 'contains_all': {
        const lower = output.toLowerCase();
        const missing = check.values.filter((value) => !lower.includes(value.toLowerCase()));
        return { ...base, passed: missing.length === 0, detail: missing.length === 0 ? `Contains: ${check.values.join(', ')}` : `Missing: ${missing.join(', ')}` };
      }
      case 'contains_any': {
        const lower = output.toLowerCase();
        const hit = check.values.find((value) => lower.includes(value.toLowerCase()));
        return { ...base, passed: hit !== undefined, detail: hit !== undefined ? `Matched "${hit}"` : `None of: ${check.values.join(', ')}` };
      }
      case 'regex': {
        const pattern = new RegExp(check.pattern, check.flags ?? '');
        const matched = pattern.test(output);
        return { ...base, passed: matched === check.expect, detail: matched ? 'Pattern matched.' : 'Pattern did not match.' };
      }
      case 'min_matches': {
        const pattern = new RegExp(check.pattern, check.flags ?? 'g');
        const matches = output.match(pattern) ?? [];
        return { ...base, passed: matches.length >= check.min, detail: `Found ${matches.length} match(es); need ${check.min}.` };
      }
      case 'not_regex': {
        const matched = new RegExp(check.pattern, check.flags ?? '').test(output);
        return { ...base, passed: !matched, detail: matched ? 'Forbidden pattern matched.' : 'Forbidden pattern absent.' };
      }
      case 'json_shape': {
        const cleaned = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
        try {
          const parsed = JSON.parse(cleaned) as Record<string, unknown>;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...base, passed: false, detail: 'Response is not a JSON object.' };
          const missing = check.requiredKeys.filter((key) => !(key in parsed));
          if (missing.length > 0) return { ...base, passed: false, detail: `Missing keys: ${missing.join(', ')}` };
          for (const [key, spec] of Object.entries(check.fieldPatterns ?? {})) {
            const value = typeof parsed[key] === 'object' && parsed[key] !== null ? JSON.stringify(parsed[key]) : String(parsed[key]);
            if (!new RegExp(spec.pattern, spec.flags ?? '').test(value)) {
              return { ...base, passed: false, detail: `Field "${key}" value ${JSON.stringify(parsed[key])} did not match ${spec.pattern}.` };
            }
          }
          return { ...base, passed: true, detail: 'JSON shape matches.' };
        } catch (error) {
          return { ...base, passed: false, detail: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
        }
      }
      case 'js_function':
        return runJsFunctionCheck(output, check);
      default:
        return { ...base, passed: false, detail: 'Unsupported acceptance check.' };
    }
  });
  const passedCount = checks.filter((check) => check.passed).length;
  return {
    passed: passedCount === checks.length,
    score: checks.length === 0 ? 0 : passedCount / checks.length,
    checks,
  };
}
