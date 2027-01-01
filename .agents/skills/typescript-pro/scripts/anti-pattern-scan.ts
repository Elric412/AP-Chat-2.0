/**
 * anti-pattern-scan — quick grep-based scan for the highest-tier anti-patterns.
 *
 * NOT a replacement for tsc + eslint — this is a fast first pass that the
 * `anti-pattern-scanner` subagent uses to seed its analysis.
 *
 * Usage:
 *   npx tsx scripts/anti-pattern-scan.ts            # scans ./src
 *   npx tsx scripts/anti-pattern-scan.ts ./packages
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve, join, extname } from 'node:path';

const root = resolve(process.argv[2] ?? 'src');

interface Finding {
  tier: 1 | 2 | 3;
  rule: string;
  file: string;
  line: number;
  text: string;
}

const TIER_1: Array<{ rule: string; pattern: RegExp }> = [
  { rule: 'ts-no-any',                    pattern: /:\s*any\b(?!\[)/ },
  { rule: 'ts-no-as-on-external-data',    pattern: /\bas\s+(?!const\b)[A-Z]\w*\s*[;,)]/ },
  { rule: 'val-env-validation',           pattern: /process\.env\.\w+\s*[!]/ },
  { rule: 'val-env-validation',           pattern: /process\.env\.\w+\s+as\s+string/ },
  { rule: 'ts-no-floating-promises',      pattern: /^\s*(?!await|return|void|const|let|var|throw|yield)\w[\w.]*\([^)]*\)\.then\(/ },
];

const TIER_2: Array<{ rule: string; pattern: RegExp }> = [
  { rule: 'ts-no-non-null-assertion',     pattern: /\w+!\.\w+/ },
  { rule: 'ts-catch-unknown-narrow',      pattern: /catch\s*\(\s*\w+\s*:\s*any\s*\)/ },
  { rule: 'be-no-redundant-envelopes',    pattern: /\{\s*success:\s*true\s*,\s*data:/ },
  { rule: 'fe-rsc-boundary',              pattern: /^['"]use\s+(client|server)['"]\s*;?\s*$/m },
];

const TIER_3: Array<{ rule: string; pattern: RegExp }> = [
  { rule: 'ts-const-objects-over-enums',  pattern: /^\s*export\s+enum\s+/m },
  { rule: 'style-named-exports',          pattern: /^\s*export\s+default\s+(function|class)\s+/m },
];

const findings: Finding[] = [];
const exts = new Set(['.ts', '.tsx', '.mts', '.cts']);

function walk(dir: string): void {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.next' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) { walk(full); continue; }
    if (!exts.has(extname(entry))) continue;

    const lines = readFileSync(full, 'utf8').split('\n');
    lines.forEach((text, idx) => {
      // Skip comment-only lines
      if (/^\s*(\/\/|\*)/.test(text)) return;

      for (const { rule, pattern } of TIER_1) {
        if (pattern.test(text)) findings.push({ tier: 1, rule, file: full, line: idx + 1, text: text.trim() });
      }
      for (const { rule, pattern } of TIER_2) {
        if (pattern.test(text)) findings.push({ tier: 2, rule, file: full, line: idx + 1, text: text.trim() });
      }
      for (const { rule, pattern } of TIER_3) {
        if (pattern.test(text)) findings.push({ tier: 3, rule, file: full, line: idx + 1, text: text.trim() });
      }
    });
  }
}

walk(root);

const byTier = (t: 1 | 2 | 3): Finding[] => findings.filter((f) => f.tier === t);

console.log(`\nAnti-pattern scan: ${root}\n`);

for (const tier of [1, 2, 3] as const) {
  const ts = byTier(tier);
  if (ts.length === 0) continue;
  console.log(`\n=== Tier ${tier} (${ts.length} finding${ts.length === 1 ? '' : 's'}) ===`);
  for (const f of ts) {
    console.log(`  [${f.rule}] ${f.file}:${f.line}`);
    console.log(`    ${f.text.slice(0, 100)}${f.text.length > 100 ? '...' : ''}`);
  }
}

if (findings.length === 0) {
  console.log('✓ No matches found by the quick scan.');
  console.log('\nNote: this is a regex-based first pass. Run `tsc` and `eslint` for the full picture.');
} else {
  console.log(`\nTotal: ${findings.length} (Tier1=${byTier(1).length}, Tier2=${byTier(2).length}, Tier3=${byTier(3).length})`);
  console.log('\nFix Tier 1 first. See references/anti-pattern-catalog.md for context.');
}

process.exit(byTier(1).length > 0 ? 1 : 0);
