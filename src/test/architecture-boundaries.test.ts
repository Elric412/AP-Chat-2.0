/**
 * Layering guard.
 *
 * The repository has eight orchestration stacks (execution, agent, swarm,
 * superagent, apx, intelligence, research, whirl) under one UI. They stay
 * navigable only while the dependency direction holds: domain code never
 * reaches into the render layer, the run server never reaches into the browser
 * store, and an adapter never depends on the server that hosts it. That
 * invariant is already true today; this test is what keeps it true, because a
 * single convenient import is all it takes to invert it.
 *
 * The scan is static (import specifiers only) so it is fast and deterministic.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(process.cwd(), 'src');

/** Domain layers that must never import the render layer. */
const DOMAIN_LAYERS = [
  'server',
  'execution',
  'agent',
  'swarm',
  'superagent',
  'apx',
  'intelligence',
  'research',
  'memory',
  'tools',
  'engine',
  'adapters',
  'session',
  'plugin',
];

interface Rule {
  from: string;
  /** Absolute directories a file in `from` may not import from. */
  forbidden: string[];
  why: string;
}

const RULES: Rule[] = [
  {
    from: 'server',
    forbidden: ['components', 'pages', 'store'],
    why: 'the run server runs headless; the UI store and React tree do not exist there',
  },
  {
    from: 'adapters',
    forbidden: ['server', 'components', 'pages', 'store'],
    why: 'a provider adapter is transport only; it must not depend on the host or the UI',
  },
];

function walk(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

function importsOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const specifiers: string[] = [];
  for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function resolveFrom(file: string, specifier: string): string | null {
  if (specifier.startsWith('@/')) return path.resolve(SRC, specifier.slice(2));
  if (specifier.startsWith('.')) return path.resolve(path.dirname(file), specifier);
  return null;
}

function violations(fromLayer: string, forbidden: string[]): string[] {
  const found: string[] = [];
  for (const file of walk(path.join(SRC, fromLayer))) {
    for (const specifier of importsOf(file)) {
      const resolved = resolveFrom(file, specifier);
      if (!resolved || !resolved.startsWith(SRC)) continue;
      const relative = path.relative(SRC, resolved).split(path.sep)[0];
      if (forbidden.includes(relative)) {
        found.push(`${path.relative(SRC, file)} imports ${specifier}`);
      }
    }
  }
  return found;
}

describe('architecture boundaries', () => {
  it('no domain layer imports the render layer', () => {
    const found: string[] = [];
    for (const layer of DOMAIN_LAYERS) {
      found.push(...violations(layer, ['components', 'pages']));
    }
    expect(found, found.join('\n')).toEqual([]);
  });

  it.each(RULES)('$from respects its dependency direction', ({ from, forbidden, why }) => {
    const found = violations(from, forbidden);
    expect(found, `${why}\n${found.join('\n')}`).toEqual([]);
  });
});
