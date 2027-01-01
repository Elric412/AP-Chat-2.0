/**
 * scaffold-result — copy the canonical result.ts and errors.ts into a project.
 *
 * Usage:
 *   npx tsx scripts/scaffold-result.ts                # writes src/result.ts and src/errors.ts
 *   npx tsx scripts/scaffold-result.ts --out src/lib  # writes to src/lib/
 *
 * Refuses to overwrite existing files. Pass --force to overwrite.
 */

import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSETS = resolve(__dirname, '..', 'assets');

const args = process.argv.slice(2);
let outDir = 'src';
let force = false;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out' && args[i + 1]) { outDir = args[i + 1]!; i++; }
  else if (args[i] === '--force') { force = true; }
  else { console.error(`Unknown flag: ${args[i]}`); process.exit(2); }
}

const sources = [
  { src: 'result.ts', dst: 'result.ts' },
  { src: 'errors.ts', dst: 'errors.ts' },
  { src: 'assertNever.ts', dst: 'utils/assertNever.ts' },
];

mkdirSync(outDir, { recursive: true });

for (const { src, dst } of sources) {
  const srcPath = join(ASSETS, src);
  const dstPath = resolve(outDir, dst);

  if (existsSync(dstPath) && !force) {
    console.error(`✗ Refusing to overwrite ${dstPath}. Pass --force if intended.`);
    process.exit(1);
  }

  mkdirSync(dirname(dstPath), { recursive: true });
  writeFileSync(dstPath, readFileSync(srcPath, 'utf8'), 'utf8');
  console.log(`✓ Wrote ${dstPath}`);
}

console.log(`\nNext: import { ok, err, type Result } from '@/result';`);
console.log(`      import { AppError, NotFound } from '@/errors';`);
console.log(`      import { assertNever } from '@/utils/assertNever';`);
