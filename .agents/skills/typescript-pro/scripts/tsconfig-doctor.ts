/**
 * tsconfig-doctor — audits a tsconfig.json and reports missing strict-mode flags.
 *
 * Usage:
 *   npx tsx scripts/tsconfig-doctor.ts            # checks ./tsconfig.json
 *   npx tsx scripts/tsconfig-doctor.ts path.json  # checks the given file
 *
 * Exit codes:
 *   0 — config is healthy
 *   1 — recommended flags are missing
 *   2 — file not found / invalid JSON
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const NON_NEGOTIABLE: Record<string, true | string> = {
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  noImplicitReturns: true,
  useUnknownInCatchVariables: true,
  verbatimModuleSyntax: true,
  isolatedModules: true,
  esModuleInterop: true,
  forceConsistentCasingInFileNames: true,
  skipLibCheck: true,
};

const NICE_TO_HAVE: Record<string, true | string> = {
  noPropertyAccessFromIndexSignature: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
};

const target = resolve(process.argv[2] ?? 'tsconfig.json');

if (!existsSync(target)) {
  console.error(`✗ Not found: ${target}`);
  process.exit(2);
}

let parsed: Record<string, unknown>;
try {
  // Strip `// ...` and `/* ... */` for JSONC support
  const raw = readFileSync(target, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  parsed = JSON.parse(raw) as Record<string, unknown>;
} catch (err) {
  console.error(`✗ Invalid JSON: ${target}`);
  console.error(err);
  process.exit(2);
}

const opts = (parsed.compilerOptions ?? {}) as Record<string, unknown>;

const missing: string[] = [];
const suboptimal: string[] = [];
const ok: string[] = [];

for (const [k, expected] of Object.entries(NON_NEGOTIABLE)) {
  if (opts[k] === expected) ok.push(k);
  else missing.push(k);
}
for (const [k, expected] of Object.entries(NICE_TO_HAVE)) {
  if (opts[k] !== expected) suboptimal.push(k);
}

console.log(`tsconfig-doctor: ${target}\n`);

if (ok.length) {
  console.log('✓ Healthy:');
  for (const k of ok) console.log(`    ${k}`);
}

if (missing.length) {
  console.log('\n✗ Missing or wrong (non-negotiable):');
  for (const k of missing) {
    const want = NON_NEGOTIABLE[k];
    console.log(`    ${k}: should be ${JSON.stringify(want)}, got ${JSON.stringify(opts[k] ?? '<unset>')}`);
  }
}

if (suboptimal.length) {
  console.log('\n! Recommended (nice-to-have):');
  for (const k of suboptimal) {
    const want = NICE_TO_HAVE[k];
    console.log(`    ${k}: consider ${JSON.stringify(want)}`);
  }
}

if (missing.length === 0) {
  console.log('\nAll non-negotiable flags are set. ✨');
  process.exit(0);
}

console.log('\nFix the missing flags. See references/tsconfig-presets.md for the rationale behind each.');
process.exit(1);
