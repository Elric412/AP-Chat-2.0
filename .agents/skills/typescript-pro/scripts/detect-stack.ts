/**
 * detect-stack — read package.json and report the TypeScript stack tag.
 *
 * Usage:
 *   npx tsx scripts/detect-stack.ts            # checks ./package.json
 *   npx tsx scripts/detect-stack.ts ./other/package.json
 *
 * Output:
 *   A JSON object describing the detected stack so the orchestrator can pick
 *   the right rule prefixes and references.
 *
 * Exit codes:
 *   0 — detection succeeded
 *   2 — file not found / invalid JSON
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

interface Stack {
  isTypeScript: boolean;
  tsVersion: string | null;
  runtime: 'node' | 'deno' | 'bun' | 'edge' | 'unknown';
  serverFramework: string | null;
  uiFramework: string | null;
  validators: string[];
  orm: string | null;
  testRunner: string | null;
  isMonorepo: boolean;
  isLibrary: boolean;
}

const target = resolve(process.argv[2] ?? 'package.json');

if (!existsSync(target)) {
  console.error(`✗ Not found: ${target}`);
  process.exit(2);
}

let pkg: Record<string, unknown>;
try {
  pkg = JSON.parse(readFileSync(target, 'utf8')) as Record<string, unknown>;
} catch (err) {
  console.error(`✗ Invalid JSON: ${target}`);
  console.error(err);
  process.exit(2);
}

const allDeps: Record<string, string> = {
  ...((pkg.dependencies as Record<string, string>) ?? {}),
  ...((pkg.devDependencies as Record<string, string>) ?? {}),
  ...((pkg.peerDependencies as Record<string, string>) ?? {}),
};

const has = (name: string): boolean => name in allDeps;
const first = (...names: string[]): string | null => names.find((n) => has(n)) ?? null;

const stack: Stack = {
  isTypeScript: has('typescript'),
  tsVersion: allDeps.typescript ?? null,

  runtime:
    has('@cloudflare/workers-types') ? 'edge'
    : has('bun-types') || has('@types/bun') ? 'bun'
    : has('@types/node') ? 'node'
    : 'unknown',

  serverFramework: first(
    'next', 'remix', '@remix-run/node',
    'hono', 'fastify', 'express',
    'elysia', '@nestjs/core', 'koa',
  ),

  uiFramework: first(
    'next', 'react', 'vue', 'svelte', 'solid-js', 'astro', '@remix-run/react',
  ),

  validators: ['zod', '@zod/mini', 'valibot', 'arktype', '@effect/schema']
    .filter((n) => has(n)),

  orm: first('drizzle-orm', '@prisma/client', 'kysely', 'mongoose', 'typeorm', 'mikro-orm'),

  testRunner: first('vitest', 'jest', '@playwright/test', 'mocha'),

  isMonorepo:
    has('turbo') || has('nx') ||
    Array.isArray((pkg.workspaces as unknown)) ||
    typeof (pkg.workspaces as { packages?: unknown })?.packages !== 'undefined',

  isLibrary:
    typeof (pkg.exports as unknown) !== 'undefined' ||
    typeof pkg.main === 'string' && !has('next') && !has('@remix-run/react'),
};

console.log(JSON.stringify(stack, null, 2));

// Suggest rule prefixes based on the detected stack
const prefixes: string[] = ['ts-', 'val-', 'style-'];
if (stack.serverFramework && stack.serverFramework !== 'next' && stack.serverFramework !== 'remix') {
  prefixes.push('be-', 'arch-');
}
if (stack.uiFramework) {
  prefixes.push('fe-', 'perf-');
}
if (stack.runtime === 'edge') prefixes.push('perf-');

console.error(`\nSuggested rule prefixes to load: ${prefixes.join(', ')}`);
