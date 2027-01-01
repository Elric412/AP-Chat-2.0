/**
 * Server-side bounded project inspection for design routing.
 * Reads only fixed candidate files and caps each file to 24 KB.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { DesignSystemSummary } from '../types/design-systems';
import type { ProjectDesignContextSnapshot } from '../types/design-systems';
import { analyzeProjectDesignContext, type ProjectFileSample } from '../extensions/design-project-context';

const MAX_BYTES = 24 * 1024;
const CANDIDATE_FILES = [
  'package.json',
  'design.md',
  'DESIGN.md',
  'Design.md',
  'tailwind.config.js',
  'tailwind.config.ts',
  'tailwind.config.cjs',
  'tailwind.config.mjs',
  'src/index.css',
  'src/app/globals.css',
  'src/styles/globals.css',
  'app/globals.css',
  'styles/globals.css',
  'index.html',
  'src/index.html',
];

function readBounded(root: string, relative: string): ProjectFileSample | null {
  try {
    const full = path.join(root, relative);
    const stat = fs.statSync(full);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    return { path: relative, content: fs.readFileSync(full, 'utf8') };
  } catch {
    return null;
  }
}

const cache = new Map<string, { at: number; value: ProjectDesignContextSnapshot }>();
const CACHE_TTL_MS = 15_000;

/** Inspect a project root for design infrastructure. Cached briefly per root. */
export function readProjectDesignContext(
  root: string,
  summaries: readonly DesignSystemSummary[],
): ProjectDesignContextSnapshot {
  const cached = cache.get(root);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  const files = CANDIDATE_FILES
    .map((relative) => readBounded(root, relative))
    .filter((sample): sample is ProjectFileSample => Boolean(sample));
  const value = analyzeProjectDesignContext(files, summaries);
  cache.set(root, { at: Date.now(), value });
  return value;
}
