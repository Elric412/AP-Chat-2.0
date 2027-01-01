/**
 * Model search hot-path benchmark.
 *
 * Every keystroke in the model picker runs the matcher over the whole catalog,
 * so this measures the folded matcher against the lowercase-`includes` matcher
 * it replaced: throughput (ops/sec) and, more importantly, how many realistic
 * queries each one answers at all.
 */

import { MODEL_REGISTRY } from '../src/constants/model-registry';
import { searchModels } from '../src/lib/model-search';
import type { ComposerModel } from '../src/lib/models';

const QUERIES = [
  'gpt',
  'gpt6.1',
  'gemini 3.1 flash',
  'flash lite',
  'sonnet',
  'claude45',
  'openrouter',
  'kimi k2',
  'opus',
  'mistral large',
];

const ITERATIONS = 20_000;

const catalog: ComposerModel[] = MODEL_REGISTRY.map((model) => ({
  key: model.id,
  name: model.displayName,
  fullName: model.displayName,
  aliases: [model.id, model.family.toLowerCase()],
  thinkingLevels: model.capabilities.supportsThinking ? ['none', 'low'] : ['none'],
  provider: model.providerId,
  company: model.providerId,
  legacy: model.isLegacy || model.deprecated,
  vision: model.capabilities.supportsVision,
}));

/** The matcher this work replaced: lowercase substring over name/fullName/aliases. */
function previousSearch(models: ComposerModel[], query: string): ComposerModel[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return models;
  const score = (haystack: string) => {
    const text = haystack.toLowerCase();
    if (text === needle) return 100;
    if (text.startsWith(needle)) return 50;
    if (text.includes(needle)) return 20;
    return 0;
  };
  return models
    .map((model) => ({
      model,
      score: Math.max(
        score(model.name),
        model.fullName ? score(model.fullName) : 0,
        Math.max(0, ...model.aliases.map(score)),
      ),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.model);
}

function measure(label: string, run: (query: string) => unknown): { opsPerSec: number; ms: number } {
  const started = performance.now();
  for (let i = 0; i < ITERATIONS; i++) {
    run(QUERIES[i % QUERIES.length]);
  }
  const ms = performance.now() - started;
  const opsPerSec = Math.round((ITERATIONS / ms) * 1000);
  const perSearchMs = ms / ITERATIONS;
  console.log(
    `${label.padEnd(18)} ${opsPerSec.toLocaleString().padStart(9)} ops/sec  ` +
      `(${perSearchMs.toFixed(3)} ms/search, ${ms.toFixed(1)} ms total)`,
  );
  return { opsPerSec, ms };
}

console.log(`catalog: ${catalog.length} models · queries: ${QUERIES.length} · iterations: ${ITERATIONS}\n`);

// Warm up both paths so the first call's JIT compilation is not measured.
for (const query of QUERIES) {
  previousSearch(catalog, query);
  searchModels(catalog, query);
}

const previous = measure('previous matcher', (query) => previousSearch(catalog, query));
const current = measure('folded matcher', (query) => searchModels(catalog, query));

console.log('\nquery coverage (results found):');
let previousMisses = 0;
let currentMisses = 0;
for (const query of QUERIES) {
  const before = previousSearch(catalog, query).length;
  const after = searchModels(catalog, query).length;
  if (before === 0) previousMisses++;
  if (after === 0) currentMisses++;
  console.log(`  ${query.padEnd(20)} previous=${String(before).padStart(3)}  folded=${String(after).padStart(3)}`);
}
console.log(`\nqueries with no result — previous: ${previousMisses}, folded: ${currentMisses}`);
console.log(`throughput ratio: ${(current.opsPerSec / previous.opsPerSec).toFixed(2)}x`);
