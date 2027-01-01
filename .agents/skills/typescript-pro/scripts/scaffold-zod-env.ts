/**
 * scaffold-zod-env — generates `src/env.ts` with a Zod-validated env loader.
 *
 * Usage:
 *   npx tsx scripts/scaffold-zod-env.ts                       # default vars
 *   npx tsx scripts/scaffold-zod-env.ts NODE_ENV PORT DB_URL  # custom list
 *
 * The generated file:
 *   - parses process.env via a Zod schema at startup
 *   - prints helpful errors and exits 1 on bad config
 *   - exports a frozen, typed `env` object
 *
 * Use `--out path/to/env.ts` to override the destination.
 */

import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
const outFlag = args.indexOf('--out');
let outPath = 'src/env.ts';
if (outFlag !== -1 && args[outFlag + 1]) {
  outPath = args[outFlag + 1]!;
  args.splice(outFlag, 2);
}

const requested = args.length
  ? args
  : ['NODE_ENV', 'PORT', 'DATABASE_URL', 'JWT_SECRET', 'LOG_LEVEL'];

// Heuristics: pick a reasonable Zod field for each known var name.
const SHAPE: Record<string, string> = {
  NODE_ENV:     `z.enum(['development', 'test', 'production']).default('development')`,
  PORT:         `z.coerce.number().int().positive().default(3000)`,
  DATABASE_URL: `z.string().url()`,
  REDIS_URL:    `z.string().url().optional()`,
  JWT_SECRET:   `z.string().min(32, 'JWT_SECRET must be ≥32 characters')`,
  SESSION_SECRET: `z.string().min(32, 'SESSION_SECRET must be ≥32 characters')`,
  LOG_LEVEL:    `z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info')`,
  STRIPE_SECRET_KEY: `z.string().min(1)`,
  STRIPE_WEBHOOK_SECRET: `z.string().min(1)`,
  OPENAI_API_KEY: `z.string().min(1)`,
};

const fields = requested
  .map((name) => `  ${name}: ${SHAPE[name] ?? `z.string().min(1)`},`)
  .join('\n');

const content = `// Auto-scaffolded by scripts/scaffold-zod-env.ts. Customize as needed.
//
// At startup, this file validates process.env and exports a typed, frozen \`env\`
// object. If anything is missing or malformed, the process exits with a clear
// message — so the failure happens at deploy time, not at 3 AM in a request handler.

import { z } from 'zod';

const EnvSchema = z.object({
${fields}
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('❌ Invalid environment configuration:');
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = Object.freeze(parsed.data);
export type Env = typeof env;
`;

const target = resolve(outPath);
if (existsSync(target)) {
  console.error(`✗ Refusing to overwrite ${target}. Pass --out <other> if intended.`);
  process.exit(1);
}

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, content, 'utf8');

console.log(`✓ Wrote ${target} with ${requested.length} env var(s).`);
console.log(`  Required: ${requested.filter((v) => !SHAPE[v]?.includes('.default(')).join(', ') || '(all have defaults)'}`);
console.log(`\nNext: import { env } from '@/env' wherever you need configuration.`);
